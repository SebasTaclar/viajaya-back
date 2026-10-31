export type BannerContent = {
  imageName?: string;
  url: string;
  link?: string;
  [key: string]: unknown;
};

export type Banner = {
  id: number;
  name: string;
  content: BannerContent;
  isActive?: boolean;
  sortOrder?: number;
  createdAt?: Date;
  updatedAt?: Date;
};
