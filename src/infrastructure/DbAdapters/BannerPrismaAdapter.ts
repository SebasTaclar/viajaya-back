import { getPrismaClient } from '../../config/PrismaClient';
import { IBannerDataSource, BannerAdminQuery } from '../../domain/interfaces/IBannerDataSource';
import { Banner, BannerContent } from '../../domain/entities/Banner';
import { Prisma } from '@prisma/client';

const bannerSelect = {
  id: true,
  name: true,
  content: true,
  isActive: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
} as const;

const toBanner = (row: {
  id: number;
  name: string;
  content: Prisma.JsonValue;
  isActive: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}): Banner => ({
  id: row.id,
  name: row.name,
  content: (typeof row.content === 'object' && row.content !== null
    ? row.content
    : {}) as BannerContent,
  isActive: row.isActive,
  sortOrder: row.sortOrder,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export class BannerPrismaAdapter implements IBannerDataSource {
  private readonly prisma = getPrismaClient();

  public async getAll(): Promise<Banner[]> {
    const banners = await this.prisma.banner.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      select: bannerSelect,
    });

    return banners.map(toBanner);
  }

  public async getAllAdmin(query?: BannerAdminQuery): Promise<Banner[]> {
    const whereClause: Prisma.BannerWhereInput = {
      ...(typeof query?.isActive === 'boolean' && { isActive: query.isActive }),
      ...(query?.search && {
        name: { contains: query.search, mode: 'insensitive' as const },
      }),
    };

    const banners = await this.prisma.banner.findMany({
      where: whereClause,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      select: bannerSelect,
    });

    return banners.map(toBanner);
  }

  public async getById(id: number): Promise<Banner | null> {
    const banner = await this.prisma.banner.findUnique({
      where: { id },
      select: bannerSelect,
    });

    return banner ? toBanner(banner) : null;
  }

  public async create(banner: Banner): Promise<Banner> {
    const newBanner = await this.prisma.banner.create({
      data: {
        name: banner.name,
        content: banner.content as unknown as Prisma.InputJsonValue,
        isActive: banner.isActive ?? true,
        sortOrder: banner.sortOrder ?? 0,
      },
      select: bannerSelect,
    });

    return toBanner(newBanner);
  }

  public async update(id: number, banner: Partial<Banner>): Promise<Banner | null> {
    try {
      const updatedBanner = await this.prisma.banner.update({
        where: { id },
        data: {
          ...(banner.name !== undefined && { name: banner.name }),
          ...(banner.content !== undefined && {
            content: banner.content as unknown as Prisma.InputJsonValue,
          }),
          ...(banner.isActive !== undefined && { isActive: banner.isActive }),
          ...(banner.sortOrder !== undefined && { sortOrder: banner.sortOrder }),
        },
        select: bannerSelect,
      });

      return toBanner(updatedBanner);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2025') {
          return null; // Banner not found
        }
      }
      throw error;
    }
  }

  public async delete(id: number): Promise<boolean> {
    try {
      await this.prisma.banner.delete({
        where: { id },
      });
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2025') {
          return false; // Banner not found
        }
      }
      throw error;
    }
  }
}
