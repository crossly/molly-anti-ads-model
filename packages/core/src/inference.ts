/**
 * Zero-dependency .mollybin INT8 Neural Inference Runtime.
 * Works identically in Chrome MV3 (Content Script / Service Worker), Node.js, and HarmonyOS ArkWeb / ArkTS.
 */

import {
  DomObservation,
  NetObservation,
  extractDomAttrIds,
  extractDomNumeric,
  extractDomTextIds,
  extractNetFeatures
} from './features';

export interface TensorMeta {
  name: string;
  shape: number[];
  dtype: 'int8_per_row' | 'float32';
  scale: number;
  offset: number;
  length: number;
}

export interface MollyBinMeta {
  model_type: 'dom' | 'net';
  version: string;
  num_features: number;
  num_mean: number[];
  num_std: number[];
  temperature: number;
  threshold_balanced: number;
  threshold_safe: number;
  tensors: TensorMeta[];
}

export interface ParsedMollyBin {
  meta: MollyBinMeta;
  int8Tensors: Map<string, Int8Array>;
  f32Tensors: Map<string, Float32Array>;
}

const SQRT_HALF = Math.SQRT1_2;

/** Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7). */
function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1.0 / (1.0 + 0.3275911 * ax);
  const y = 1.0 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax);
  return sign * y;
}

function geluInPlace(vec: Float32Array): void {
  for (let i = 0; i < vec.length; i++) {
    const x = vec[i];
    vec[i] = 0.5 * x * (1.0 + erfApprox(x * SQRT_HALF));
  }
}

function layerNormInPlace(vec: Float32Array, w: Float32Array, b: Float32Array): void {
  const n = vec.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += vec[i];
  const mean = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = vec[i] - mean;
    varSum += d * d;
  }
  const invStd = 1.0 / Math.sqrt(varSum / n + 1e-5);
  for (let i = 0; i < n; i++) {
    vec[i] = (vec[i] - mean) * invStd * w[i] + b[i];
  }
}

function linear(input: Float32Array, weight: Float32Array, bias: Float32Array, outDim: number): Float32Array {
  const inDim = input.length;
  const out = new Float32Array(outDim);
  for (let o = 0; o < outDim; o++) {
    let acc = bias[o];
    const rowOff = o * inDim;
    for (let i = 0; i < inDim; i++) {
      acc += input[i] * weight[rowOff + i];
    }
    out[o] = acc;
  }
  return out;
}

function sigmoid(x: number): number {
  if (x >= 30) return 1.0;
  if (x <= -30) return 0.0;
  return 1.0 / (1.0 + Math.exp(-x));
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

export function parseMollyBin(buffer: ArrayBuffer | Uint8Array): ParsedMollyBin {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.byteLength < 12 ||
      bytes[0] !== 0x4d || bytes[1] !== 0x4c || bytes[2] !== 0x41 || bytes[3] !== 0x44) {
    throw new Error('Invalid .mollybin header magic (expected MLAD)');
  }
  const version = view.getUint32(4, true);
  if (version !== 1) throw new Error(`Unsupported .mollybin version: ${version}`);
  const metaLen = view.getUint32(8, true);
  const metaStr = decodeUtf8(bytes.subarray(12, 12 + metaLen));
  const meta: MollyBinMeta = JSON.parse(metaStr);

  const payloadBase = bytes.byteOffset + 12 + metaLen;
  const int8Tensors = new Map<string, Int8Array>();
  const f32Tensors = new Map<string, Float32Array>();

  for (const t of meta.tensors) {
    const start = payloadBase + t.offset;
    if (t.dtype.startsWith('int8')) {
      int8Tensors.set(t.name, new Int8Array(bytes.buffer, start, t.length));
    } else {
      // Ensure 4-byte aligned copy if needed
      if (start % 4 === 0) {
        f32Tensors.set(t.name, new Float32Array(bytes.buffer, start, t.length / 4));
      } else {
        const copy = bytes.slice(12 + metaLen + t.offset, 12 + metaLen + t.offset + t.length);
        f32Tensors.set(t.name, new Float32Array(copy.buffer));
      }
    }
  }
  return { meta, int8Tensors, f32Tensors };
}

export class MollyDomModel {
  public readonly meta: MollyBinMeta;
  public readonly attrBuckets: number;
  public readonly attrDim: number;
  public readonly textBuckets: number;
  public readonly textDim: number;
  private readonly numHidden: number;
  private readonly h1Dim: number;
  private readonly h2Dim: number;
  private readonly mean: Float32Array;
  private readonly std: Float32Array;
  private readonly attrEmb: Int8Array;
  private readonly attrScale: Float32Array;
  private readonly textEmb: Int8Array;
  private readonly textScale: Float32Array;
  private readonly numW: Float32Array;
  private readonly numB: Float32Array;
  private readonly fc1W: Float32Array;
  private readonly fc1B: Float32Array;
  private readonly ln1W: Float32Array;
  private readonly ln1B: Float32Array;
  private readonly fc2W: Float32Array;
  private readonly fc2B: Float32Array;
  private readonly ln2W: Float32Array;
  private readonly ln2B: Float32Array;
  private readonly outW: Float32Array;
  private readonly outB: Float32Array;

  constructor(buffer: ArrayBuffer | Uint8Array) {
    const parsed = parseMollyBin(buffer);
    if (parsed.meta.model_type !== 'dom') {
      throw new Error(`Expected 'dom' model, got '${parsed.meta.model_type}'`);
    }
    this.meta = parsed.meta;
    const shapeOf = (name: string): number[] => {
      const t = parsed.meta.tensors.find((x) => x.name === name);
      if (!t) throw new Error(`Missing tensor metadata: ${name}`);
      return t.shape;
    };
    const [aBuckets, aDim] = shapeOf('attr_emb.weight');
    const [tBuckets, tDim] = shapeOf('text_emb.weight');
    this.attrBuckets = aBuckets;
    this.attrDim = aDim;
    this.textBuckets = tBuckets;
    this.textDim = tDim;
    this.numHidden = shapeOf('num_fc.weight')[0];
    this.h1Dim = shapeOf('fc1.weight')[0];
    this.h2Dim = shapeOf('fc2.weight')[0];

    this.mean = Float32Array.from(parsed.meta.num_mean);
    this.std = Float32Array.from(parsed.meta.num_std);
    this.attrEmb = parsed.int8Tensors.get('attr_emb.weight')!;
    this.attrScale = parsed.f32Tensors.get('attr_emb.weight.scale')!;
    this.textEmb = parsed.int8Tensors.get('text_emb.weight')!;
    this.textScale = parsed.f32Tensors.get('text_emb.weight.scale')!;
    this.numW = parsed.f32Tensors.get('num_fc.weight')!;
    this.numB = parsed.f32Tensors.get('num_fc.bias')!;
    this.fc1W = parsed.f32Tensors.get('fc1.weight')!;
    this.fc1B = parsed.f32Tensors.get('fc1.bias')!;
    this.ln1W = parsed.f32Tensors.get('ln1.weight')!;
    this.ln1B = parsed.f32Tensors.get('ln1.bias')!;
    this.fc2W = parsed.f32Tensors.get('fc2.weight')!;
    this.fc2B = parsed.f32Tensors.get('fc2.bias')!;
    this.ln2W = parsed.f32Tensors.get('ln2.weight')!;
    this.ln2B = parsed.f32Tensors.get('ln2.bias')!;
    this.outW = parsed.f32Tensors.get('out.weight')!;
    this.outB = parsed.f32Tensors.get('out.bias')!;
  }

  public predictProbability(obs: DomObservation): number {
    const rawNumFull = extractDomNumeric(obs);
    const nFeat = this.mean.length;
    const rawNum = rawNumFull.length === nFeat ? rawNumFull : rawNumFull.slice(0, nFeat);
    const attrIds = extractDomAttrIds(obs, 64, this.attrBuckets);
    const textIds = extractDomTextIds(obs.text || '', 96, this.textBuckets);

    for (let i = 0; i < nFeat; i++) {
      rawNum[i] = (rawNum[i] - this.mean[i]) / this.std[i];
    }

    const numH = linear(rawNum, this.numW, this.numB, this.numHidden);
    geluInPlace(numH);

    const concat = new Float32Array(this.numHidden + this.attrDim + this.textDim);
    concat.set(numH, 0);

    // Mean pool attribute embeddings
    if (attrIds.length > 0) {
      const inv = 1.0 / attrIds.length;
      const aDim = this.attrDim;
      const aBase = this.numHidden;
      for (let k = 0; k < attrIds.length; k++) {
        const id = attrIds[k];
        const scale = this.attrScale[id] * inv;
        const rowOff = id * aDim;
        for (let d = 0; d < aDim; d++) {
          concat[aBase + d] += this.attrEmb[rowOff + d] * scale;
        }
      }
    }

    // Mean pool text embeddings
    if (textIds.length > 0) {
      const inv = 1.0 / textIds.length;
      const tDim = this.textDim;
      const tBase = this.numHidden + this.attrDim;
      for (let k = 0; k < textIds.length; k++) {
        const id = textIds[k];
        const scale = this.textScale[id] * inv;
        const rowOff = id * tDim;
        for (let d = 0; d < tDim; d++) {
          concat[tBase + d] += this.textEmb[rowOff + d] * scale;
        }
      }
    }

    const h1 = linear(concat, this.fc1W, this.fc1B, this.h1Dim);
    layerNormInPlace(h1, this.ln1W, this.ln1B);
    geluInPlace(h1);

    const h2 = linear(h1, this.fc2W, this.fc2B, this.h2Dim);
    layerNormInPlace(h2, this.ln2W, this.ln2B);
    geluInPlace(h2);

    const logit = linear(h2, this.outW, this.outB, 1)[0];
    return sigmoid(logit / this.meta.temperature);
  }
}

export class MollyNetModel {
  public readonly meta: MollyBinMeta;
  public readonly urlBuckets: number;
  public readonly urlDim: number;
  public readonly useMaxPool: boolean;
  private readonly numHidden: number;
  private readonly h1Dim: number;
  private readonly h2Dim: number;
  private readonly mean: Float32Array;
  private readonly std: Float32Array;
  private readonly urlEmb: Int8Array;
  private readonly urlScale: Float32Array;
  private readonly numW: Float32Array;
  private readonly numB: Float32Array;
  private readonly fc1W: Float32Array;
  private readonly fc1B: Float32Array;
  private readonly ln1W: Float32Array;
  private readonly ln1B: Float32Array;
  private readonly fc2W: Float32Array;
  private readonly fc2B: Float32Array;
  private readonly ln2W: Float32Array;
  private readonly ln2B: Float32Array;
  private readonly outW: Float32Array;
  private readonly outB: Float32Array;

  constructor(buffer: ArrayBuffer | Uint8Array) {
    const parsed = parseMollyBin(buffer);
    if (parsed.meta.model_type !== 'net') {
      throw new Error(`Expected 'net' model, got '${parsed.meta.model_type}'`);
    }
    this.meta = parsed.meta;
    const shapeOf = (name: string): number[] => {
      const t = parsed.meta.tensors.find((x) => x.name === name);
      if (!t) throw new Error(`Missing tensor metadata: ${name}`);
      return t.shape;
    };
    const [uBuckets, uDim] = shapeOf('url_emb.weight');
    this.urlBuckets = uBuckets;
    this.urlDim = uDim;
    this.numHidden = shapeOf('num_fc.weight')[0];
    const [h1Dim, fc1InDim] = shapeOf('fc1.weight');
    this.h1Dim = h1Dim;
    this.useMaxPool = fc1InDim === this.numHidden + uDim * 2;
    this.h2Dim = shapeOf('fc2.weight')[0];

    this.mean = Float32Array.from(parsed.meta.num_mean);
    this.std = Float32Array.from(parsed.meta.num_std);
    this.urlEmb = parsed.int8Tensors.get('url_emb.weight')!;
    this.urlScale = parsed.f32Tensors.get('url_emb.weight.scale')!;
    this.numW = parsed.f32Tensors.get('num_fc.weight')!;
    this.numB = parsed.f32Tensors.get('num_fc.bias')!;
    this.fc1W = parsed.f32Tensors.get('fc1.weight')!;
    this.fc1B = parsed.f32Tensors.get('fc1.bias')!;
    this.ln1W = parsed.f32Tensors.get('ln1.weight')!;
    this.ln1B = parsed.f32Tensors.get('ln1.bias')!;
    this.fc2W = parsed.f32Tensors.get('fc2.weight')!;
    this.fc2B = parsed.f32Tensors.get('fc2.bias')!;
    this.ln2W = parsed.f32Tensors.get('ln2.weight')!;
    this.ln2B = parsed.f32Tensors.get('ln2.bias')!;
    this.outW = parsed.f32Tensors.get('out.weight')!;
    this.outB = parsed.f32Tensors.get('out.bias')!;
  }

  public predictProbability(obs: NetObservation): number {
    const { numeric: rawFull, urlIds } = extractNetFeatures(obs, this.urlBuckets);
    const nFeat = this.mean.length;
    const numeric = rawFull.length === nFeat ? rawFull : rawFull.slice(0, nFeat);
    for (let i = 0; i < nFeat; i++) {
      numeric[i] = (numeric[i] - this.mean[i]) / this.std[i];
    }

    const numH = linear(numeric, this.numW, this.numB, this.numHidden);
    geluInPlace(numH);

    const uDim = this.urlDim;
    const concat = new Float32Array(this.numHidden + (this.useMaxPool ? uDim * 2 : uDim));
    concat.set(numH, 0);

    if (urlIds.length > 0) {
      const inv = 1.0 / urlIds.length;
      const meanBase = this.numHidden;
      if (this.useMaxPool) {
        const maxBase = this.numHidden + uDim;
        for (let d = 0; d < uDim; d++) concat[maxBase + d] = -1e9;
        for (let k = 0; k < urlIds.length; k++) {
          const id = urlIds[k];
          const s = this.urlScale[id];
          const rowOff = id * uDim;
          for (let d = 0; d < uDim; d++) {
            const val = this.urlEmb[rowOff + d] * s;
            concat[meanBase + d] += val * inv;
            if (val > concat[maxBase + d]) concat[maxBase + d] = val;
          }
        }
      } else {
        for (let k = 0; k < urlIds.length; k++) {
          const id = urlIds[k];
          const s = this.urlScale[id] * inv;
          const rowOff = id * uDim;
          for (let d = 0; d < uDim; d++) {
            concat[meanBase + d] += this.urlEmb[rowOff + d] * s;
          }
        }
      }
    }

    const h1 = linear(concat, this.fc1W, this.fc1B, this.h1Dim);
    layerNormInPlace(h1, this.ln1W, this.ln1B);
    geluInPlace(h1);

    const h2 = linear(h1, this.fc2W, this.fc2B, this.h2Dim);
    layerNormInPlace(h2, this.ln2W, this.ln2B);
    geluInPlace(h2);

    const logit = linear(h2, this.outW, this.outB, 1)[0];
    return sigmoid(logit / this.meta.temperature);
  }
}
