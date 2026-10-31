import { NotFoundError, ValidationError } from '../../shared/exceptions';
import { Logger } from '../../shared/Logger';
import { IRecaudoDataSource } from '../../domain/interfaces/IRecaudoDataSource';
import { IClientDataSource } from '../../domain/interfaces/IClientDataSource';
import { Recaudo, Prisma } from '@prisma/client';
import { AuditService } from './AuditService';
import {
  AUDIT_ACTIONS,
  AUDIT_STATUS,
  AUDIT_TABLES,
  AuditActor,
  auditSnapshot,
} from '../../domain/entities/AuditLog';

export interface RecaudoRequest {
  clientId: number;
  fecha?: string;
  valor: number;
  data?: Prisma.InputJsonValue;
}

export interface UpdateRecaudoRequest {
  fecha?: string;
  valor?: number;
  data?: Prisma.InputJsonValue;
}

const SYSTEM_ACTOR: AuditActor = { userId: null, username: 'system' };

export interface CreateRecaudoFromWompiPaymentInput {
  purchaseId: number;
  clientId?: number | null;
  buyerIdentificationNumber: string;
  valor: number;
  currency?: string;
  amountInCents?: number;
  wompiTransactionId?: string;
  reference: string;
  fecha?: Date;
}

export interface CreateRecaudoFromWompiPaymentResult {
  created: boolean;
  recaudoId?: number;
  reason?: 'duplicate' | 'amount_mismatch' | 'currency_mismatch' | 'client_not_found';
}

export interface RecaudoResponse {
  id: number;
  clientId: number;
  fecha: Date;
  valor: number;
  data?: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
  client?: { id: number; name: string; cedula: string } | null;
}

function toRecaudoResponse(recaudo: Recaudo): RecaudoResponse {
  const withClient = recaudo as Recaudo & {
    client?: { id: number; name: string; cedula: string };
  };

  return {
    id: withClient.id,
    clientId: withClient.clientId,
    fecha: withClient.fecha,
    valor: Number(withClient.valor),
    data: withClient.data,
    createdAt: withClient.createdAt,
    updatedAt: withClient.updatedAt,
    client: withClient.client
      ? {
          id: withClient.client.id,
          name: withClient.client.name,
          cedula: withClient.client.cedula,
        }
      : null,
  };
}

export class RecaudoService {
  private logger: Logger;
  private recaudoDataSource: IRecaudoDataSource;
  private clientDataSource: IClientDataSource;
  private auditService: AuditService;

  constructor(
    logger: Logger,
    recaudoDataSource: IRecaudoDataSource,
    clientDataSource: IClientDataSource,
    auditService: AuditService
  ) {
    this.logger = logger;
    this.recaudoDataSource = recaudoDataSource;
    this.clientDataSource = clientDataSource;
    this.auditService = auditService;
  }

  private async recordRecaudoChange(
    action: typeof AUDIT_ACTIONS.CREATE | typeof AUDIT_ACTIONS.UPDATE | typeof AUDIT_ACTIONS.DELETE,
    entityId: number,
    actor: AuditActor | undefined,
    data: Record<string, unknown>
  ): Promise<void> {
    await this.auditService.record({
      action,
      tableName: AUDIT_TABLES.RECAUDOS,
      entityId,
      actor,
      status: AUDIT_STATUS.SUCCESS,
      data,
    });
  }

  async getAllRecaudos(
    page?: number,
    limit?: number,
    clientId?: number
  ): Promise<{ recaudos: RecaudoResponse[]; total: number }> {
    this.logger.info(`Fetching recaudos - clientId: ${clientId || 'all'}`);

    const result = await this.recaudoDataSource.getAll(page, limit, clientId);
    return {
      recaudos: result.recaudos.map(toRecaudoResponse),
      total: result.total,
    };
  }

  async getRecaudosByClientId(
    clientId: number,
    page?: number,
    limit?: number
  ): Promise<{ recaudos: RecaudoResponse[]; total: number }> {
    this.logger.info(`Fetching recaudos for client ${clientId}`);

    const result = await this.recaudoDataSource.getByClientId(clientId, page, limit);
    return {
      recaudos: result.recaudos.map(toRecaudoResponse),
      total: result.total,
    };
  }

  async getOwnClientId(userId: number): Promise<number | null> {
    const clients = await this.clientDataSource.getByUserId(userId);
    return clients.length > 0 ? clients[0].id : null;
  }

  async getRecaudosByUserId(
    userId: number,
    page?: number,
    limit?: number
  ): Promise<{ recaudos: RecaudoResponse[]; total: number }> {
    const clientId = await this.getOwnClientId(userId);
    if (!clientId) {
      return { recaudos: [], total: 0 };
    }
    return this.getRecaudosByClientId(clientId, page, limit);
  }

  async getRecaudoById(id: number): Promise<RecaudoResponse> {
    this.logger.info(`Fetching recaudo by ID: ${id}`);

    const recaudo = await this.recaudoDataSource.getById(id);
    if (!recaudo) {
      throw new NotFoundError(`Recaudo with ID ${id} not found`);
    }

    return toRecaudoResponse(recaudo);
  }

  async createRecaudo(data: RecaudoRequest, actor?: AuditActor): Promise<RecaudoResponse> {
    this.logger.info(`Creating recaudo for client ${data.clientId}`);

    if (!data.clientId) throw new ValidationError('clientId is required');
    if (data.valor === undefined || data.valor === null) {
      throw new ValidationError('valor is required');
    }
    if (typeof data.valor !== 'number' || isNaN(data.valor) || data.valor <= 0) {
      throw new ValidationError('valor must be a number greater than 0');
    }

    const client = await this.clientDataSource.getById(data.clientId);
    if (!client) {
      throw new NotFoundError(`Client with ID ${data.clientId} not found`);
    }

    const recaudo = await this.recaudoDataSource.create({
      clientId: data.clientId,
      fecha: data.fecha ? new Date(data.fecha) : undefined,
      valor: data.valor,
      data: data.data,
    });

    this.logger.info(`Recaudo created with ID: ${recaudo.id}`);

    await this.recordRecaudoChange(AUDIT_ACTIONS.CREATE, recaudo.id, actor, {
      after: auditSnapshot(recaudo),
    });

    return toRecaudoResponse(recaudo);
  }

  async createRecaudoFromWompiPayment(
    input: CreateRecaudoFromWompiPaymentInput
  ): Promise<CreateRecaudoFromWompiPaymentResult> {
    this.logger.info(
      `Creating recaudo from Wompi payment - purchaseId: ${input.purchaseId}`
    );

    // Idempotencia: 1 compra aprobada = 1 recaudo (unique en purchase_id)
    const existing = await this.recaudoDataSource.getByPurchaseId(input.purchaseId);
    if (existing) {
      this.logger.info(
        `Recaudo already exists for purchase ${input.purchaseId} (recaudo ${existing.id}), skipping`
      );
      return { created: false, recaudoId: existing.id, reason: 'duplicate' };
    }

    // Validar moneda
    if (input.currency && input.currency.toUpperCase() !== 'COP') {
      this.logger.logWarning('Currency mismatch for recaudo from Wompi payment', {
        purchaseId: input.purchaseId,
        expected: 'COP',
        received: input.currency,
      });
      return { created: false, reason: 'currency_mismatch' };
    }

    // Validar monto (solo si el proveedor lo envía)
    if (
      typeof input.amountInCents === 'number' &&
      input.amountInCents !== Math.round(input.valor * 100)
    ) {
      this.logger.logWarning('Amount mismatch for recaudo from Wompi payment', {
        purchaseId: input.purchaseId,
        purchaseAmount: input.valor,
        transactionAmountInCents: input.amountInCents,
      });
      return { created: false, reason: 'amount_mismatch' };
    }

    // Resolver cliente: preferir clientId de la compra, fallback por cédula
    let clientId = input.clientId ?? null;
    if (!clientId) {
      const client = await this.clientDataSource.getByCedula(input.buyerIdentificationNumber);
      if (!client) {
        this.logger.logWarning('Client not found for recaudo from Wompi payment', {
          purchaseId: input.purchaseId,
          cedula: input.buyerIdentificationNumber,
        });
        return { created: false, reason: 'client_not_found' };
      }
      clientId = client.id;
    }

    try {
      const recaudo = await this.recaudoDataSource.create({
        clientId,
        purchaseId: input.purchaseId,
        fecha: input.fecha,
        valor: input.valor,
        data: {
          provider: 'WOMPI',
          purchaseId: input.purchaseId,
          reference: input.reference,
          wompiTransactionId: input.wompiTransactionId ?? null,
          amountInCents: input.amountInCents ?? Math.round(input.valor * 100),
          currency: (input.currency || 'COP').toUpperCase(),
          status: 'COMPLETED',
        },
      });

      this.logger.info(`Recaudo ${recaudo.id} created from Wompi payment`, {
        purchaseId: input.purchaseId,
        clientId,
        valor: input.valor,
      });

      await this.recordRecaudoChange(AUDIT_ACTIONS.CREATE, recaudo.id, SYSTEM_ACTOR, {
        after: auditSnapshot(recaudo),
        source: 'wompi_payment',
      });

      return { created: true, recaudoId: recaudo.id };
    } catch (error) {
      // Unique violation en purchase_id: otro webhook/cleanup lo creó primero
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.info(`Recaudo for purchase ${input.purchaseId} already created concurrently`);
        return { created: false, reason: 'duplicate' };
      }
      throw error;
    }
  }

  async updateRecaudo(id: number, data: UpdateRecaudoRequest, actor?: AuditActor): Promise<RecaudoResponse> {
    this.logger.info(`Updating recaudo ${id}`);

    const existing = await this.recaudoDataSource.getById(id);
    if (!existing) {
      throw new NotFoundError(`Recaudo with ID ${id} not found`);
    }

    const beforeSnapshot = auditSnapshot(existing);

    if (data.valor !== undefined && (typeof data.valor !== 'number' || isNaN(data.valor) || data.valor <= 0)) {
      throw new ValidationError('valor must be a number greater than 0');
    }

    const recaudo = await this.recaudoDataSource.update(id, {
      fecha: data.fecha ? new Date(data.fecha) : undefined,
      valor: data.valor,
      data: data.data,
    });

    await this.recordRecaudoChange(AUDIT_ACTIONS.UPDATE, id, actor, {
      before: beforeSnapshot,
      after: auditSnapshot(recaudo),
    });

    return toRecaudoResponse(recaudo);
  }

  async deleteRecaudo(id: number, actor?: AuditActor): Promise<void> {
    this.logger.info(`Deleting recaudo ${id}`);

    const existing = await this.recaudoDataSource.getById(id);
    if (!existing) {
      throw new NotFoundError(`Recaudo with ID ${id} not found`);
    }

    await this.recaudoDataSource.delete(id);
    this.logger.info(`Recaudo ${id} deleted successfully`);

    await this.recordRecaudoChange(AUDIT_ACTIONS.DELETE, id, actor, {
      before: auditSnapshot(existing),
    });
  }
}
