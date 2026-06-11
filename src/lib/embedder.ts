import { pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';

// FORK PATCH (vault): multilingual model so Vietnamese (vn-bank-deep-research) content
// embeds usefully. Upstream used the English-only Xenova/all-MiniLM-L6-v2 (384-dim).
// paraphrase-multilingual-MiniLM-L12-v2 is also 384-dim, so the sqlite-vec schema is unchanged.
const MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';

export class Embedder {
  private extractor: FeatureExtractionPipeline | null = null;

  async init(): Promise<void> {
    this.extractor = await pipeline('feature-extraction', MODEL, {
      dtype: 'q8',
    }) as FeatureExtractionPipeline;
  }

  async embed(text: string): Promise<Float32Array> {
    if (!this.extractor) throw new Error('Embedder not initialized. Call init() first.');
    const output = await this.extractor(text, {
      pooling: 'mean',
      normalize: true,
    });
    return new Float32Array(output.tolist()[0] as number[]);
  }

  async dispose(): Promise<void> {
    if (this.extractor) {
      await this.extractor.dispose();
      this.extractor = null;
    }
  }

  static buildEmbeddingText(
    title: string,
    tags: string[],
    content: string,
  ): string {
    // FORK PATCH (vault): embed title + tags + FULL body, not just the first paragraph.
    // Upstream embedded only `content.split(/\n\n+/)[0]`, which left note bodies semantically
    // invisible (the panel's "body isn't embedded" finding). The model truncates to its context
    // window, so long raw bodies are still capped — true multi-chunk embedding is a follow-up
    // (see vault plan §11-A); this single-vector full-body pass already covers short claims fully
    // and captures far more of every note than the first paragraph did.
    const parts = [title];
    if (tags.length > 0) {
      parts.push(tags.join(', '));
    }
    const body = content.trim();
    if (body) {
      parts.push(body);
    }
    return parts.join('\n');
  }
}
