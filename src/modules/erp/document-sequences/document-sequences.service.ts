import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CreateDocumentSequenceDto } from './dto/create-document-sequence.dto';
import { UpdateDocumentSequenceDto } from './dto/update-document-sequence.dto';

@Injectable()
export class DocumentSequencesService {
  constructor(private db: PrismaService) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private normalizedPrefix(prefix?: string | null) {
    return prefix?.trim() || null;
  }

  private async validateSalesOrderTaxMode(documentTypeId: string, mode: string) {
    if (!['STANDARD', 'NET_ONLY'].includes(mode)) {
      throw new BadRequestException('El tratamiento de impuestos de la serie no es válido');
    }
    if (mode !== 'NET_ONLY') return;

    const documentType = await this.prisma.document_types.findFirst({
      where: { id: documentTypeId, deleted_at: null },
      select: { category: true, direction: true, calculates_taxes: true },
    });
    if (documentType?.category !== 'ORDER' || Number(documentType.direction) !== 1) {
      throw new BadRequestException('El modo de OV en neto solo se puede configurar en secuencias de órdenes de venta');
    }
    if (documentType.calculates_taxes === false) {
      throw new BadRequestException('Para diferenciar el cálculo por secuencia, habilitá el cálculo de impuestos en el tipo de OV; esta opción omitirá el IVA solo en esta serie.');
    }
  }

  private async assertAvailableScope(
    pointOfSale: string,
    prefix: string | null,
    documentTypeIds: string[],
    excludeId?: string,
  ) {
    const sameSeries = await this.prisma.document_sequences.findMany({
      where: {
        point_of_sale: pointOfSale,
        prefix,
        id: excludeId ? { not: excludeId } : undefined,
      },
      include: { document_type_sequences: true },
    });

    const active = sameSeries.filter(sequence => !sequence.deleted_at);
    const deleted = sameSeries.find(sequence => sequence.deleted_at);
    const requested = new Set(documentTypeIds);
    const conflicting = active.find(sequence => {
      const linkedTypes = sequence.document_type_sequences.map(link => link.document_type_id);
      // Una serie histórica sin tipos vinculados se considera de alcance general.
      return linkedTypes.length === 0 || requested.size === 0 || linkedTypes.some(id => requested.has(id));
    });

    if (conflicting) {
      throw new BadRequestException(
        `Ya existe una secuencia para el punto de venta ${pointOfSale} y alguno de los tipos de documento seleccionados`,
      );
    }
    if (deleted && active.length === 0) {
      throw new BadRequestException(
        `Existe una secuencia eliminada para el punto de venta ${pointOfSale}. Recuperala o usá otra serie.`,
      );
    }
  }

  async create(dto: CreateDocumentSequenceDto) {
    const name = dto.name?.trim() ?? '';
    const pointOfSale = dto.point_of_sale?.trim() ?? '';
    if (!name) throw new BadRequestException('Ingresá un nombre para la secuencia');
    if (!pointOfSale) throw new BadRequestException('Ingresá el punto de venta');
    if (name.length > 50) {
      throw new BadRequestException('El nombre no puede superar los 50 caracteres');
    }
    if (pointOfSale.length > 10) {
      throw new BadRequestException('El punto de venta no puede superar los 10 caracteres');
    }
    if ((dto.prefix?.trim().length ?? 0) > 20) {
      throw new BadRequestException('El prefijo no puede superar los 20 caracteres');
    }
    if (dto.range_start != null && dto.range_end != null && dto.range_end < dto.range_start) {
      throw new BadRequestException('El fin del rango no puede ser menor que el inicio');
    }

    const documentTypeIds = [...new Set(dto.document_type_ids ?? [])];
    if (documentTypeIds.length !== 1) {
      throw new BadRequestException('Seleccioná un único tipo de documento para la serie');
    }
    const salesOrderTaxMode = dto.sales_order_tax_mode ?? 'STANDARD';
    await this.validateSalesOrderTaxMode(documentTypeIds[0], salesOrderTaxMode);
    const prefix = this.normalizedPrefix(dto.prefix);
    await this.assertAvailableScope(pointOfSale, prefix, documentTypeIds);

    const nextNumber = dto.next_number
      ?? (dto.range_start != null && dto.range_start > 0 ? dto.range_start : 1);
    if (dto.range_start != null && dto.range_start > 0 && nextNumber < dto.range_start) {
      throw new BadRequestException('El próximo número no puede ser menor que el inicio del rango');
    }
    if (dto.range_end != null && nextNumber > dto.range_end) {
      throw new BadRequestException('El próximo número no puede superar el fin del rango');
    }

    return this.prisma.$transaction(async (tx) => {
      const sequence = await tx.document_sequences.create({
        data: {
          name,
          point_of_sale: pointOfSale,
          prefix,
          range_start: dto.range_start,
          range_end: dto.range_end,
          current_number: nextNumber - 1,
          automatic: dto.automatic ?? true,
          sales_order_tax_mode: salesOrderTaxMode,
          active: true,
        },
      });

      if (documentTypeIds.length) {
        await tx.document_type_sequences.createMany({
          data: documentTypeIds.map((dtId) => ({
            document_type_id: dtId,
            sequence_id: sequence.id,
            is_default: false,
          })),
        });
      }

      return tx.document_sequences.findFirst({
        where: { id: sequence.id, deleted_at: null },
        include: {
          document_type_sequences: {
            include: {
              document_types: true,
            },
          },
        },
      });
    });
  }

  async findAll() {
    return this.prisma.document_sequences.findMany({
      where: { deleted_at: null },
      include: {
        document_type_sequences: {
          include: {
            document_types: {
              select: { id: true, code: true, description: true },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  async findOne(id: string) {
    const seq = await this.prisma.document_sequences.findFirst({
      where: { id, deleted_at: null },
      include: {
        document_type_sequences: {
          include: {
            document_types: true,
          },
        },
      },
    });
    if (!seq) throw new NotFoundException('Secuencia no encontrada');
    return seq;
  }

  async previewNextNumber(documentTypeId: string, sequenceId?: string) {
    if (!documentTypeId) throw new BadRequestException('Seleccioná un tipo de documento');

    const documentType = await this.prisma.document_types.findFirst({
      where: { id: documentTypeId, deleted_at: null, active: true },
      select: { id: true, code: true },
    });
    if (!documentType) throw new NotFoundException('Tipo de documento no encontrado');

    if (sequenceId) {
      const sequence = await this.prisma.document_sequences.findFirst({
        where: {
          id: sequenceId,
          active: true,
          deleted_at: null,
          document_type_sequences: { some: { document_type_id: documentTypeId } },
        },
        select: { current_number: true, range_end: true, point_of_sale: true, prefix: true },
      });
      if (!sequence) throw new BadRequestException('El punto de venta no corresponde al tipo de documento');

      const nextNumber = sequence.current_number + 1;
      if (sequence.range_end != null && nextNumber > sequence.range_end) {
        throw new BadRequestException('La secuencia seleccionada está agotada');
      }
      const pointOfSale = String(sequence.point_of_sale).padStart(4, '0');
      return {
        next_number: nextNumber,
        point_of_sale: pointOfSale,
        prefix: sequence.prefix,
        formatted: `${sequence.prefix ? `${sequence.prefix} ` : ''}${pointOfSale}-${String(nextNumber).padStart(8, '0')}`,
        source: 'SEQUENCE',
      };
    }

    const last = await this.prisma.documents.findFirst({
      where: { document_type_id: documentTypeId },
      orderBy: { number: 'desc' },
      select: { number: true },
    });
    const nextNumber = (last?.number ?? 0) + 1;
    return {
      next_number: nextNumber,
      point_of_sale: null,
      prefix: documentType.code,
      formatted: `${documentType.code} ${String(nextNumber).padStart(8, '0')}`,
      source: 'DOCUMENT_TYPE',
    };
  }

  async update(id: string, dto: UpdateDocumentSequenceDto) {
    const current = await this.findOne(id);
    const name = typeof dto.name === 'string' ? dto.name.trim() : dto.name === undefined ? current.name : '';
    const pointOfSale = typeof dto.point_of_sale === 'string'
      ? dto.point_of_sale.trim()
      : dto.point_of_sale === undefined
        ? current.point_of_sale
        : '';
    if (!name) throw new BadRequestException('Ingresá un nombre para la secuencia');
    if (!pointOfSale) throw new BadRequestException('Ingresá el punto de venta');
    const prefix = dto.prefix !== undefined ? this.normalizedPrefix(dto.prefix) : current.prefix;
    const documentTypeIds = Array.from(new Set<string>((dto.document_type_ids
      ?? current.document_type_sequences.map(link => link.document_type_id)) as string[]));
    if (documentTypeIds.length !== 1) {
      throw new BadRequestException('Cada serie debe pertenecer a un único tipo de documento');
    }
    const salesOrderTaxMode = dto.sales_order_tax_mode ?? current.sales_order_tax_mode ?? 'STANDARD';
    await this.validateSalesOrderTaxMode(documentTypeIds[0], salesOrderTaxMode);
    await this.assertAvailableScope(pointOfSale, prefix, documentTypeIds, id);

    const rangeStart = dto.range_start ?? current.range_start;
    const rangeEnd = dto.range_end ?? current.range_end;
    if (rangeStart != null && rangeEnd != null && rangeEnd < rangeStart) {
      throw new BadRequestException('El fin del rango no puede ser menor que el inicio');
    }

    return this.prisma.$transaction(async (tx) => {
      const { document_type_ids, next_number, ...sequenceData } = dto;
      if (sequenceData.name !== undefined) sequenceData.name = name;
      if (sequenceData.point_of_sale !== undefined) sequenceData.point_of_sale = pointOfSale;

      if (next_number !== undefined) {
        const highestIssued = await tx.documents.aggregate({
          where: { document_sequence_id: id },
          _max: { number: true },
        });
        const minimumNext = (highestIssued._max.number ?? 0) + 1;
        if (next_number < minimumNext) {
          throw new BadRequestException(
            `El próximo número debe ser ${minimumNext} o mayor porque la secuencia ya tiene comprobantes emitidos`,
          );
        }

        const rangeEnd = dto.range_end ?? current.range_end;
        const rangeStart = dto.range_start ?? current.range_start;
        if (rangeStart != null && rangeStart > 0 && next_number < rangeStart) {
          throw new BadRequestException('El próximo número no puede ser menor que el inicio del rango');
        }
        if (rangeEnd != null && next_number > rangeEnd) {
          throw new BadRequestException('El próximo número no puede superar el fin del rango');
        }
      }

      const sequence = await tx.document_sequences.update({
        where: { id },
        data: {
          ...sequenceData,
          ...(next_number !== undefined ? { current_number: next_number - 1 } : {}),
          ...(dto.prefix !== undefined ? { prefix } : {}),
        },
      });

      if (document_type_ids !== undefined) {
        await tx.document_type_sequences.deleteMany({
          where: { sequence_id: id },
        });

        if (document_type_ids.length > 0) {
          await tx.document_type_sequences.createMany({
            data: document_type_ids.map((dtId) => ({
              document_type_id: dtId,
              sequence_id: id,
              is_default: false,
            })),
          });
        }
      }

      return this.findOne(id);
    });
  }

  async remove(id: string) {
    const seq = await this.findOne(id);
    const linkCount = await this.prisma.document_type_sequences.count({
      where: { sequence_id: id },
    });
    if (linkCount > 0) {
      throw new BadRequestException('No se puede eliminar una secuencia asociada a tipos de documento');
    }
    return this.prisma.document_sequences.update({
      where: { id },
      data: { deleted_at: new Date() },
    });
  }

  async getNextNumber(sequenceId: string): Promise<number> {
    const seq = await this.prisma.document_sequences.findUnique({
      where: { id: sequenceId },
    });
    if (!seq) throw new NotFoundException('Secuencia no encontrada');

    if (seq.range_end && seq.current_number >= seq.range_end) {
      throw new BadRequestException('Secuencia agotada');
    }

    const updated = await this.prisma.document_sequences.update({
      where: { id: sequenceId },
      data: { current_number: { increment: 1 } },
    });

    return updated.current_number;
  }
}
