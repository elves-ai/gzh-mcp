export interface Credentials {
  appId: string;
  appSecret: string;
  apiBase?: string;
  tokenUrl?: string;
  proxyToken?: string;
  httpProxy?: string;
}

export class APIError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly draftUnchanged?: boolean,
  ) {
    super(message);
    this.name = 'APIError';
  }
}

export interface DraftRef {
  id: string;
  index: number;
}

export type Picture = { name: string; mimeType: string; data: Buffer } | { image_media_id: string };
export type CreatedDraft = DraftRef & { imageMediaIds?: string[] };

export interface ArticleOptions {
  dir?: string;
  md?: string;
  html?: string;
  theme?: string;
  css?: string;
  cover?: string;
  title?: string;
  author?: string;
  digest?: string;
  id?: string;
  index?: number;
}

export interface Article extends Partial<DraftRef> {
  title: string;
  html: string;
  author?: string;
  digest?: string;
  updatedAt?: number;
  articleType?: string;
  contentSourceUrl?: string;
  thumbMediaId?: string;
  coverUrl?: string;
  needOpenComment?: number;
  onlyFansCanComment?: number;
  coverInfo?: Record<string, unknown>;
  productInfo?: Record<string, unknown>;
  imageInfo?: Record<string, unknown>;
  // Local, prevalidated snapshots only. Never serialize their bytes in a preview or binding.
  pictures?: Picture[];
  coverPath?: string;
  assetsRoot?: string;
}
