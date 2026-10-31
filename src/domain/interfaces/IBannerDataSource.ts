import { Banner } from '../entities/Banner';

export interface BannerAdminQuery {
  isActive?: boolean;
  search?: string;
}

export interface IBannerDataSource {
  getAll(): Promise<Banner[]>;
  getAllAdmin(query?: BannerAdminQuery): Promise<Banner[]>;
  getById(id: number): Promise<Banner | null>;
  create(banner: Banner): Promise<Banner>;
  update(id: number, banner: Partial<Banner>): Promise<Banner | null>;
  delete(id: number): Promise<boolean>;
}
