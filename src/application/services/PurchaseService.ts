import { PrismaClient } from '@prisma/client';
import { WompiService } from '../../infrastructure/services/WompiService';
import { Logger } from '../../shared/Logger';
import { IOrderDetailDataSource } from '../../domain/interfaces/IOrderDetailDataSource';
import { IProductDataSource } from '../../domain/interfaces/IProductDataSource';
import { IClientDataSource } from '../../domain/interfaces/IClientDataSource';
import { ValidationError } from '../../shared/exceptions';

// Función utilitaria para normalizar colores
function normalizeColor(color: string): string {
  return color
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, ''); // Eliminar tildes y acentos
}

export interface CartItem {
  productId: number;
  quantity: number;
  selectedColor?: string;
}

export interface CreatePurchaseRequest {
  // Cedula del cliente CRM (requerida - debe existir en clients)
  buyerIdentificationNumber: string;

  // Valor del pago en pesos (requerido si no se envian items)
  amount?: number;

  // Datos del comprador (opcionales - si se omiten se usan los del cliente CRM)
  buyerEmail?: string;
  buyerName?: string;
  buyerContactNumber?: string;
  shippingAddress?: string;

  // Items del carrito (legacy e-commerce - opcional)
  items?: CartItem[];
}

export interface CreatePurchaseResponse {
  success: true;
  purchaseId: number;
  wompiTransactionId: string;
  paymentUrl: string;
  totalAmount: number;
  items: {
    productName: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    selectedColor?: string;
  }[];
}

// Interfaces adicionales para tipado estricto
interface ProductForValidation {
  id: number;
  name: string;
  price: number;
  status: string;
  colors: string | string[];
}

interface ValidatedCartItem extends CartItem {
  product: ProductForValidation;
  unitPrice: number;
  totalPrice: number;
}

interface FormattedPurchase {
  id: number;
  buyerEmail: string;
  buyerName: string;
  buyerContactNumber?: string;
  status: string;
  orderStatus: string;
  amount: number;
  currency: string;
  mercadopagoPaymentId?: string;
  wompiTransactionId?: string;
  externalReference?: string;
  items: Array<{
    productName: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    selectedColor?: string;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

interface PurchaseStatistics {
  totalPurchases: number;
  approvedCount: number;
  completedCount: number;
  pendingCount: number;
  cancelledCount: number;
  rejectedCount: number;
  failedCount: number;
  totalRevenue: number;
  uniqueProductsSold: number;
}

interface BackupData {
  statistics: PurchaseStatistics;
  allPurchases: FormattedPurchase[];
  generatedAt: string;
}

interface UpdatePurchaseData {
  buyerEmail?: string;
  buyerName?: string;
  buyerContactNumber?: string;
}

interface UpdatePurchaseResult {
  success: boolean;
  message: string;
  updatedPurchase: FormattedPurchase;
}

interface PurchaseUpdateFields {
  updatedAt: Date;
  buyerEmail?: string;
  buyerName?: string;
  buyerContactNumber?: string;
}

export class PurchaseService {
  private prisma: PrismaClient;
  private wompiService: WompiService;
  private orderDetailDataSource: IOrderDetailDataSource;
  private productDataSource: IProductDataSource;
  private clientDataSource: IClientDataSource;

  constructor(
    prisma: PrismaClient,
    orderDetailDataSource: IOrderDetailDataSource,
    productDataSource: IProductDataSource,
    clientDataSource: IClientDataSource
  ) {
    this.prisma = prisma;
    this.wompiService = new WompiService();
    this.orderDetailDataSource = orderDetailDataSource;
    this.productDataSource = productDataSource;
    this.clientDataSource = clientDataSource;
  }

  async createPurchase(request: CreatePurchaseRequest): Promise<CreatePurchaseResponse> {
    try {
      Logger.info('Creating purchase', {
        buyerIdentificationNumber: request.buyerIdentificationNumber,
        amount: request.amount,
        itemCount: request.items?.length ?? 0,
      });

      // 1. Validaciones básicas (fuera de la transacción)
      this.validatePurchaseRequest(request);

      // 1.1. El comprador debe ser un cliente CRM existente (por cédula)
      const client = await this.clientDataSource.getByCedula(request.buyerIdentificationNumber);
      if (!client) {
        throw new ValidationError(
          `Client with identification number ${request.buyerIdentificationNumber} not found. Please verify`
        );
      }

      // 2. Calcular el total: items (legacy) o valor directo del pago
      let validatedItems: ValidatedCartItem[] = [];
      let totalAmount: number;

      if (request.items && request.items.length > 0) {
        validatedItems = await this.validateAndCalculateItems(request.items);
        totalAmount = validatedItems.reduce((sum, item) => sum + item.totalPrice, 0);
      } else {
        totalAmount = Math.round(request.amount as number); // En pesos
      }

      // 2.1. Datos del comprador: request con fallback al cliente CRM
      const buyerEmail = request.buyerEmail?.trim() || client.email || '';
      const buyerName = request.buyerName?.trim() || client.name;
      const buyerContactNumber = request.buyerContactNumber?.trim() || client.phone;

      // 3. Usar transacción de Prisma para garantizar integridad de datos
      const result = await this.prisma.$transaction(async (prisma) => {
        Logger.info('Starting database transaction for purchase creation');

        // 3.1. Crear Purchase principal
        const externalReference = `REF-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

        const purchase = await prisma.purchase.create({
          data: {
            buyerEmail,
            buyerName,
            buyerIdentificationNumber: request.buyerIdentificationNumber,
            buyerContactNumber,
            shippingAddress: request.shippingAddress,
            status: 'PENDING',
            orderStatus: 'PENDING',
            amount: totalAmount, // En pesos, no en centavos
            currency: 'COP',
            paymentProvider: 'WOMPI',
            externalReference: externalReference,
            preferenceId: '', // Se actualizará después
            clientId: client.id,
          },
        });

        Logger.info('Purchase created in transaction', { purchaseId: purchase.id });

        // 3.2. Crear OrderDetails solo si hay items (legacy e-commerce)
        const createdOrderDetails = [];
        for (const item of validatedItems) {
          const orderDetail = await prisma.orderDetail.create({
            data: {
              purchaseId: purchase.id,
              productName: item.product.name, // Guardar el nombre del producto
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.totalPrice,
              selectedColor: item.selectedColor,
            },
          });
          createdOrderDetails.push(orderDetail);
        }

        Logger.info('OrderDetails created in transaction', {
          count: createdOrderDetails.length,
          purchaseId: purchase.id,
        });

        // 3.3. Crear transacción en Wompi (crítico: dentro de la transacción)
        const wompiTransaction = await this.wompiService.createPayment({
          externalReference: externalReference, // Usar el externalReference único generado
          amount: totalAmount,
          buyerEmail,
          buyerName,
          buyerIdentificationNumber: request.buyerIdentificationNumber,
          buyerContactNumber,
        });

        Logger.info('Wompi transaction created in transaction', {
          wompiTransactionId: wompiTransaction.transactionId,
          purchaseId: purchase.id,
        });

        // 3.4. Actualizar Purchase con datos de Wompi (dentro de la transacción)
        const updatedPurchase = await prisma.purchase.update({
          where: { id: purchase.id },
          data: {
            preferenceId: wompiTransaction.transactionId,
            wompiTransactionId: wompiTransaction.transactionId,
          },
        });

        Logger.info('Purchase updated with Wompi data in transaction', {
          purchaseId: purchase.id,
          wompiTransactionId: wompiTransaction.transactionId,
        });

        // 3.5. Retornar todos los datos necesarios para la respuesta
        return {
          purchase: updatedPurchase,
          wompiTransaction,
          validatedItems,
          totalAmount,
        };
      });

      // 4. La transacción fue exitosa, construir respuesta
      Logger.info('Purchase transaction completed successfully', {
        purchaseId: result.purchase.id,
        wompiTransactionId: result.wompiTransaction.transactionId,
        totalAmount: result.totalAmount,
      });

      return {
        success: true,
        purchaseId: result.purchase.id,
        wompiTransactionId: result.wompiTransaction.transactionId,
        paymentUrl: result.wompiTransaction.paymentUrl,
        totalAmount: result.totalAmount,
        items: result.validatedItems.map((item) => ({
          productName: item.product.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          totalPrice: item.totalPrice,
          selectedColor: item.selectedColor,
        })),
      };
    } catch (error) {
      Logger.error('Error creating purchase (transaction rolled back)', error);
      throw error;
    }
  }

  private validatePurchaseRequest(request: CreatePurchaseRequest): void {
    // Validar cedula (obligatoria - se valida existencia contra clientes CRM)
    if (!request.buyerIdentificationNumber || request.buyerIdentificationNumber.trim().length === 0) {
      throw new ValidationError('buyerIdentificationNumber is required');
    }

    const hasItems = Array.isArray(request.items) && request.items.length > 0;

    // Debe venir amount o items (el pago principal es por valor)
    if (!hasItems && (request.amount === undefined || request.amount === null)) {
      throw new ValidationError('amount is required');
    }

    // Validar valor del pago (pesos)
    if (request.amount !== undefined && request.amount !== null) {
      if (typeof request.amount !== 'number' || isNaN(request.amount) || request.amount <= 0) {
        throw new ValidationError('amount must be a number greater than 0');
      }
    }

    // Validar email si se envia
    if (request.buyerEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(request.buyerEmail)) {
        throw new ValidationError('Invalid email format');
      }
    }

    // Validar nombre si se envia
    if (request.buyerName && request.buyerName.trim().length < 2) {
      throw new ValidationError('Buyer name must be at least 2 characters long');
    }

    // La cedula no se valida por formato: se valida contra clientes CRM existentes (getByCedula)

    // Validar número de contacto si se envia
    if (request.buyerContactNumber && request.buyerContactNumber.length < 10) {
      throw new ValidationError('Contact number must be at least 10 characters long');
    }
  }

  private async validateAndCalculateItems(items: CartItem[]): Promise<ValidatedCartItem[]> {
    const validatedItems: ValidatedCartItem[] = [];

    for (const item of items) {
      // Validar cantidad
      if (!item.quantity || item.quantity <= 0) {
        throw new ValidationError(`Quantity must be greater than 0 for product ${item.productId}`);
      }

      // Obtener producto
      const product = await this.productDataSource.getById(item.productId);
      if (!product) {
        throw new ValidationError(`Product ${item.productId} not found`);
      }

      // Verificar disponibilidad
      if (product.status !== 'available') {
        throw new ValidationError(`Product ${product.name} is not available`);
      }

      // Validar color si se especifica
      if (item.selectedColor) {
        Logger.info('Product available colors', { productColors: product.colors });

        // Obtener colores disponibles del producto
        let availableColors: string[] = [];
        if (product.colors) {
          if (typeof product.colors === 'string') {
            try {
              availableColors = JSON.parse(product.colors);
            } catch {
              // Si no es JSON válido, tratarlo como string único
              availableColors = [product.colors];
            }
          } else if (Array.isArray(product.colors)) {
            availableColors = product.colors;
          }
        }

        Logger.info('Validating color selection', {
          availableColors,
          selectedColor: item.selectedColor,
        });

        // Normalizar tanto el color seleccionado como los disponibles para comparar
        const normalizedSelectedColor = normalizeColor(item.selectedColor);
        const normalizedAvailableColors = availableColors.map((color) => normalizeColor(color));

        if (!normalizedAvailableColors.includes(normalizedSelectedColor)) {
          throw new ValidationError(
            `Color ${item.selectedColor} not available for ${product.name}. Available colors: ${availableColors.join(', ')}`
          );
        }
      }

      const unitPrice = Number(product.price);
      const totalPrice = unitPrice * item.quantity;

      validatedItems.push({
        ...item,
        product: product as ProductForValidation,
        unitPrice,
        totalPrice,
      });
    }

    return validatedItems;
  }

  // Mantener métodos existentes para compatibilidad
  async updatePaymentStatus(
    wompiTransactionId: string,
    status: string,
    paymentData?: { externalReference?: string; [key: string]: unknown }
  ): Promise<void> {
    try {
      Logger.info('Updating payment status', {
        wompiTransactionId,
        status,
        externalReference: paymentData?.externalReference,
      });

      // Buscar purchase por wompiTransactionId o externalReference
      let purchase = await this.prisma.purchase.findFirst({
        where: {
          wompiTransactionId: wompiTransactionId,
        },
      });

      if (!purchase && paymentData?.externalReference) {
        purchase = await this.prisma.purchase.findFirst({
          where: {
            externalReference: paymentData.externalReference,
          },
        });
      }

      if (!purchase) {
        Logger.warn('Purchase not found for payment', {
          wompiTransactionId,
          externalReference: paymentData?.externalReference,
        });
        return;
      }

      // Actualizar status
      await this.prisma.purchase.update({
        where: { id: purchase.id },
        data: {
          status: status,
          wompiTransactionId: wompiTransactionId,
          updatedAt: new Date(),
        },
      });

      Logger.info('Payment status updated successfully', {
        purchaseId: purchase.id,
        oldStatus: purchase.status,
        newStatus: status,
        wompiTransactionId,
      });
    } catch (error) {
      Logger.error('Error updating payment status', error);
      throw error;
    }
  }

  async getPurchasesByEmail(email: string): Promise<FormattedPurchase[]> {
    try {
      Logger.info('Getting purchases by email', { email });

      const purchases = await this.prisma.purchase.findMany({
        where: { buyerEmail: email },
        include: {
          orderDetails: true,
        },
        orderBy: { updatedAt: 'desc' },
      });

      const formattedPurchases: FormattedPurchase[] = purchases.map((purchase) => ({
        id: purchase.id,
        buyerEmail: purchase.buyerEmail,
        buyerName: purchase.buyerName,
        buyerContactNumber: purchase.buyerContactNumber,
        status: purchase.status,
        orderStatus: purchase.orderStatus,
        amount: purchase.amount,
        currency: purchase.currency,
        mercadopagoPaymentId: purchase.mercadopagoPaymentId,
        wompiTransactionId: purchase.wompiTransactionId,
        externalReference: purchase.externalReference,
        wallpaperNumbers: purchase.orderDetails.map((detail) => detail.productName), // Para compatibilidad (ahora nombres)
        items: purchase.orderDetails.map((detail) => ({
          productName: detail.productName,
          quantity: detail.quantity,
          unitPrice: Number(detail.unitPrice),
          totalPrice: Number(detail.totalPrice),
          selectedColor: detail.selectedColor,
        })),
        createdAt: purchase.createdAt,
        updatedAt: purchase.updatedAt,
      }));

      Logger.info('Purchases retrieved successfully', {
        email,
        count: formattedPurchases.length,
      });

      return formattedPurchases;
    } catch (error) {
      Logger.error('Error getting purchases by email', error);
      throw error;
    }
  }

  // Otros métodos mantenidos para compatibilidad...
  async getAllPurchases(): Promise<FormattedPurchase[]> {
    try {
      Logger.info('Getting all purchases');

      const purchases = await this.prisma.purchase.findMany({
        include: {
          orderDetails: true,
        },
        orderBy: { updatedAt: 'desc' },
      });

      const formattedPurchases: FormattedPurchase[] = purchases.map((purchase) => ({
        id: purchase.id,
        buyerEmail: purchase.buyerEmail,
        buyerName: purchase.buyerName,
        buyerContactNumber: purchase.buyerContactNumber,
        status: purchase.status,
        orderStatus: purchase.orderStatus,
        amount: purchase.amount,
        currency: purchase.currency,
        mercadopagoPaymentId: purchase.mercadopagoPaymentId,
        wompiTransactionId: purchase.wompiTransactionId,
        externalReference: purchase.externalReference,
        wallpaperNumbers: purchase.orderDetails.map((detail) => detail.productName), // Para compatibilidad
        items: purchase.orderDetails.map((detail) => ({
          productName: detail.productName,
          quantity: detail.quantity,
          unitPrice: Number(detail.unitPrice),
          totalPrice: Number(detail.totalPrice),
          selectedColor: detail.selectedColor,
        })),
        createdAt: purchase.createdAt,
        updatedAt: purchase.updatedAt,
      }));

      Logger.info('All purchases retrieved successfully', {
        count: formattedPurchases.length,
      });

      return formattedPurchases;
    } catch (error) {
      Logger.error('Error getting all purchases', error);
      throw error;
    }
  }

  async generateBackupData(logger: Logger): Promise<BackupData> {
    try {
      logger.logInfo('Generating backup data');

      const purchases = await this.prisma.purchase.findMany({
        include: {
          orderDetails: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      const statistics = {
        totalPurchases: purchases.length,
        approvedCount: 0,
        completedCount: 0,
        pendingCount: 0,
        cancelledCount: 0,
        rejectedCount: 0,
        failedCount: 0,
        totalRevenue: 0,
        uniqueProductsSold: 0,
      };

      const soldProducts = new Set<string>();

      for (const purchase of purchases) {
        const status = purchase.status.toUpperCase();
        switch (status) {
          case 'APPROVED':
            statistics.approvedCount++;
            statistics.totalRevenue += purchase.amount;
            purchase.orderDetails.forEach((detail) => soldProducts.add(detail.productName));
            break;
          case 'COMPLETED':
            statistics.completedCount++;
            statistics.totalRevenue += purchase.amount;
            purchase.orderDetails.forEach((detail) => soldProducts.add(detail.productName));
            break;
          case 'PENDING':
            statistics.pendingCount++;
            break;
          case 'CANCELLED':
            statistics.cancelledCount++;
            break;
          case 'REJECTED':
            statistics.rejectedCount++;
            break;
          case 'FAILED':
            statistics.failedCount++;
            break;
        }
      }

      statistics.uniqueProductsSold = soldProducts.size;

      const formattedPurchases: FormattedPurchase[] = purchases.map((purchase) => ({
        id: purchase.id,
        buyerEmail: purchase.buyerEmail,
        buyerName: purchase.buyerName,
        buyerContactNumber: purchase.buyerContactNumber,
        status: purchase.status,
        orderStatus: purchase.orderStatus,
        amount: purchase.amount,
        currency: purchase.currency,
        mercadopagoPaymentId: purchase.mercadopagoPaymentId,
        wompiTransactionId: purchase.wompiTransactionId,
        externalReference: purchase.externalReference,
        wallpaperNumbers: purchase.orderDetails.map((detail) => detail.productName), // Para compatibilidad
        items: purchase.orderDetails.map((detail) => ({
          productName: detail.productName,
          quantity: detail.quantity,
          unitPrice: Number(detail.unitPrice),
          totalPrice: Number(detail.totalPrice),
          selectedColor: detail.selectedColor,
        })),
        createdAt: purchase.createdAt,
        updatedAt: purchase.updatedAt,
      }));

      return {
        statistics,
        allPurchases: formattedPurchases,
        generatedAt: new Date().toISOString(),
      };
    } catch (error) {
      logger.logError('Error generating backup data', error);
      throw error;
    }
  }

  async resendEmailForPurchase(
    purchaseId: string,
    logger: Logger
  ): Promise<{ success: boolean; message: string }> {
    try {
      logger.logInfo('Resending email for purchase', { purchaseId });

      const purchase = await this.prisma.purchase.findUnique({
        where: { id: parseInt(purchaseId) },
        include: {
          orderDetails: true,
        },
      });

      if (!purchase) {
        throw new Error('Purchase not found');
      }

      const isSuccessfulPayment = ['APPROVED', 'COMPLETED'].includes(purchase.status.toUpperCase());
      if (!isSuccessfulPayment) {
        throw new Error(
          `Cannot resend email. Purchase status is: ${purchase.status}. Only APPROVED or COMPLETED purchases can have emails resent.`
        );
      }

      const emailData = {
        buyerEmail: purchase.buyerEmail,
        buyerName: purchase.buyerName,
        buyerContactNumber: purchase.buyerContactNumber || 'No proporcionado',
        items: purchase.orderDetails.map((detail) => ({
          productName: detail.productName,
          quantity: detail.quantity,
          unitPrice: Number(detail.unitPrice),
          totalPrice: Number(detail.totalPrice),
        })),
        totalAmount: purchase.amount,
        currency: purchase.currency,
        status: purchase.status,
        paymentId: purchase.wompiTransactionId || 'N/A',
        purchaseDate: purchase.updatedAt,
      };

      const { getEmailService } = await import('../../shared/serviceProvider');
      const emailService = getEmailService(logger);
      await emailService.sendPaymentConfirmationEmail(emailData);

      return {
        success: true,
        message: 'Payment confirmation email resent successfully',
      };
    } catch (error) {
      logger.logError('Error resending email for purchase.', error);
      throw error;
    }
  }

  async updatePurchase(
    purchaseId: string,
    updateData: UpdatePurchaseData,
    logger: Logger
  ): Promise<UpdatePurchaseResult> {
    try {
      logger.logInfo('Updating purchase', { purchaseId, updateData });

      const purchase = await this.prisma.purchase.findUnique({
        where: { id: parseInt(purchaseId) },
        include: {
          orderDetails: true,
        },
      });

      if (!purchase) {
        throw new Error('Purchase not found');
      }

      if (updateData.buyerEmail) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(updateData.buyerEmail)) {
          throw new Error('Invalid email format');
        }
      }

      if (updateData.buyerName && updateData.buyerName.trim().length < 2) {
        throw new Error('Buyer name must be at least 2 characters long');
      }

      const dataToUpdate: PurchaseUpdateFields = { updatedAt: new Date() };
      if (updateData.buyerEmail) dataToUpdate.buyerEmail = updateData.buyerEmail;
      if (updateData.buyerName) dataToUpdate.buyerName = updateData.buyerName.trim();
      if (updateData.buyerContactNumber)
        dataToUpdate.buyerContactNumber = updateData.buyerContactNumber;

      const updatedPurchase = await this.prisma.purchase.update({
        where: { id: purchase.id },
        data: dataToUpdate,
        include: {
          orderDetails: true,
        },
      });

      const formattedPurchase: FormattedPurchase = {
        id: updatedPurchase.id,
        buyerEmail: updatedPurchase.buyerEmail,
        buyerName: updatedPurchase.buyerName,
        buyerContactNumber: updatedPurchase.buyerContactNumber,
        status: updatedPurchase.status,
        orderStatus: updatedPurchase.orderStatus,
        amount: updatedPurchase.amount,
        currency: updatedPurchase.currency,
        mercadopagoPaymentId: updatedPurchase.mercadopagoPaymentId,
        wompiTransactionId: updatedPurchase.wompiTransactionId,
        externalReference: updatedPurchase.externalReference,
        items: updatedPurchase.orderDetails.map((detail) => ({
          productName: detail.productName,
          quantity: detail.quantity,
          unitPrice: Number(detail.unitPrice),
          totalPrice: Number(detail.totalPrice),
          selectedColor: detail.selectedColor,
        })),
        createdAt: updatedPurchase.createdAt,
        updatedAt: updatedPurchase.updatedAt,
      };

      return {
        success: true,
        message: 'Purchase updated successfully',
        updatedPurchase: formattedPurchase,
      };
    } catch (error) {
      logger.logError('Error updating purchase', error);
      throw error;
    }
  }
}
