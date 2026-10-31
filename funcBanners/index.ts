import { Context, HttpRequest } from '@azure/functions';
import { Logger } from '../src/shared/Logger';
import { ApiResponseBuilder } from '../src/shared/ApiResponse';
import { getBannerService } from '../src/shared/serviceProvider';
import { withApiHandler } from '../src/shared/apiHandler';
import { AuthenticatedUser } from '../src/shared/authMiddleware';
import { validateAuthToken } from '../src/shared/authHelper';
import { isAdmin, isSuperAdmin } from '../src/shared/roleMiddleware';
import { BannerAdminQuery } from '../src/domain/interfaces/IBannerDataSource';

const authenticate = async (req: HttpRequest, log: Logger): Promise<AuthenticatedUser | null> => {
  const authHeader = req.headers.authorization || req.headers.Authorization;

  if (!authHeader) {
    return null;
  }

  try {
    const token = validateAuthToken(authHeader);
    const { verifyToken } = await import('../src/shared/jwtHelper');
    const userPayload = verifyToken(token);

    const user: AuthenticatedUser = {
      id: userPayload.id,
      email: userPayload.email,
      name: userPayload.name,
      role: userPayload.role,
      membershipPaid: userPayload.membershipPaid,
    };

    log.logInfo(`User authenticated successfully: ${user.email}`);
    return user;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Authentication failed';
    log.logError(`Authentication failed: ${errorMessage}`);
    throw new Error('Invalid or expired token');
  }
};

const requireAdmin = (user: AuthenticatedUser | null): string | null => {
  if (!user) return 'Unauthorized: Missing authorization header';
  if (!isAdmin(user) && !isSuperAdmin(user)) {
    return 'Forbidden: You do not have permission to perform this action';
  }
  return null;
};

const funcBanners = async (
  _context: Context,
  req: HttpRequest,
  log: Logger
): Promise<unknown> => {
  const bannerService = getBannerService(log);
  const method = req.method?.toUpperCase();
  const bannerId = req.params?.id;

  // GET público: solo banners activos
  if (method === 'GET' && !bannerId && req.query.all !== 'true') {
    log.logInfo('Processing GET request for banners (public)');
    const banners = await bannerService.getAllBanners();
    return ApiResponseBuilder.success(
      { count: banners.length, banners },
      'Banners retrieved successfully'
    );
  }

  // Todo lo demás (GET ?all=true, GET por id, POST, PUT, DELETE) requiere token admin/superadmin
  let user: AuthenticatedUser | null = null;
  try {
    user = await authenticate(req, log);
  } catch {
    return ApiResponseBuilder.error('Unauthorized: Invalid or expired token', 401);
  }

  const forbidden = requireAdmin(user);
  if (forbidden) {
    return forbidden.includes('Forbidden')
      ? ApiResponseBuilder.error(forbidden, 403)
      : ApiResponseBuilder.error(forbidden, 401);
  }

  log.logInfo(`Processing ${method} request for banners (admin)`, {
    bannerId,
    userId: user!.id,
  });

  switch (method) {
    case 'GET': {
      if (bannerId) {
        const banner = await bannerService.getBannerById(bannerId);
        return ApiResponseBuilder.success(banner, 'Banner retrieved successfully');
      }

      const query: BannerAdminQuery = {
        ...(req.query.isActive === 'true' && { isActive: true }),
        ...(req.query.isActive === 'false' && { isActive: false }),
        ...(typeof req.query.q === 'string' && { search: req.query.q }),
      };
      const banners = await bannerService.getAllBannersAdmin(query);
      return ApiResponseBuilder.success(
        { count: banners.length, banners },
        'Banners retrieved successfully'
      );
    }

    case 'POST': {
      if (bannerId) {
        return ApiResponseBuilder.validationError([
          'ID should not be provided when creating a banner',
        ]);
      }
      const newBanner = await bannerService.createBanner(req.body);
      return ApiResponseBuilder.success(newBanner, 'Banner created successfully');
    }

    case 'PUT': {
      if (!bannerId) {
        return ApiResponseBuilder.validationError(['Banner ID is required for update']);
      }
      const updatedBanner = await bannerService.updateBanner(bannerId, req.body);
      return ApiResponseBuilder.success(updatedBanner, 'Banner updated successfully');
    }

    case 'DELETE':
      if (!bannerId) {
        return ApiResponseBuilder.validationError(['Banner ID is required for deletion']);
      }
      await bannerService.deleteBanner(bannerId);
      return ApiResponseBuilder.success(null, 'Banner deleted successfully');

    default:
      return ApiResponseBuilder.validationError([`HTTP method ${method} not supported`]);
  }
};

export default withApiHandler(funcBanners);
