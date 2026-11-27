// documents-types.service.ts
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { FiscalValidationService } from '@/common/services/fiscal-validation.service';
import { CreateDocumentsTypeDto } from './dto/create-documents-type.dto';
import { UpdateDocumentsTypeDto } from './dto/update-documents-type.dto';

@Injectable()
export class DocumentsTypesService {
  constructor(
    private db: PrismaService,
    private readonly fiscalValidation: FiscalValidationService,
  ) {}

  // Getter privado para reutilizar en todos los métodos
  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private async ensureCodeAvailable(code: string, excludeId?: string) {
    const existing = await this.prisma.document_types.findFirst({
      where: {
        code: { equals: code, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });

    if (existing) {
      throw new BadRequestException(`El código “${code}” ya está utilizado. Elegí otro.`);
    }
  }

  private async ensureSequencesAreAvailable(sequenceIds: string[], documentTypeId?: string) {
    if (!sequenceIds.length) return;
    const occupied = await this.prisma.document_type_sequences.findFirst({
      where: {
        sequence_id: { in: sequenceIds },
        document_type_id: documentTypeId ? { not: documentTypeId } : undefined,
      },
      include: { document_sequences: true, document_types: true },
    });
    if (occupied) {
      throw new BadRequestException(
        `La serie PV ${occupied.document_sequences.point_of_sale} · ${occupied.document_sequences.name} ya pertenece a ${occupied.document_types.code}`,
      );
    }
  }

  async create(dto: CreateDocumentsTypeDto) {
    const code = dto.code?.trim() ?? '';
    const description = dto.description?.trim() ?? '';
    if (!code) throw new BadRequestException('Ingresá un código para el tipo de documento');
    if (!description) throw new BadRequestException('Ingresá una descripción para el tipo de documento');
    if (![1, -1].includes(Number(dto.direction))) {
      throw new BadRequestException('La dirección debe ser Venta (1) o Compra (-1)');
    }
    await this.ensureCodeAvailable(code);

    const { document_sequence_id, document_sequence_ids, ...rest } = {
      ...dto,
      code,
      description,
    };
    rest.affects_stock = rest.category === 'REMITO';
    if (rest.category !== 'REMITO' || rest.direction !== 1) rest.requires_fiscal_authorization = null;

    const sequenceIds = [...new Set(document_sequence_ids ?? (document_sequence_id ? [document_sequence_id] : []))];
    await this.ensureSequencesAreAvailable(sequenceIds);

    return this.prisma.$transaction(async (tx) => {
      const docType = await tx.document_types.create({
        data: rest,
      });

      if (sequenceIds.length > 0) {
        await tx.document_type_sequences.createMany({
          data: sequenceIds.map((sequenceId) => ({
            document_type_id: docType.id,
            sequence_id: sequenceId,
          })),
        });
      }

      return tx.document_types.findUnique({
        where: { id: docType.id },
        include: {
          document_type_sequences: {
            include: { document_sequences: true },
          },
        },
      });
    });
  }

  async findAll(direction?: number, issuerCondition?: string) {
    const where: any = { deleted_at: null }

    if (direction !== undefined) {
      where.direction = direction
    }

    if (issuerCondition) {
      const validLetters = this.fiscalValidation.getValidLetterTypes(issuerCondition)
      if (validLetters.length > 0) {
        where.OR = [
          { letter_type: { in: validLetters } },
          { letter_type: null },
        ]
      }
    }

    return this.prisma.document_types.findMany({
      where,
      include: {
        document_type_sequences: {
          include: { document_sequences: true },
        },
        document_type_taxes: { include: { taxes: true } },
        system_modules: {
          select: {
            id: true,
            code: true,
            name: true,
          },
        },
      },
    });
  }

  async findOne(id: string) {
    const documentType = await this.prisma.document_types.findUnique({
      where: { id },
      include: {
        document_type_sequences: {
          include: { document_sequences: true },
        },
      },
    });

    if (!documentType) {
      throw new NotFoundException(`DocumentType with id ${id} not found`);
    }

    return documentType;
  }

  async update(id: string, dto: UpdateDocumentsTypeDto) {
    const exists = await this.prisma.document_types.findUnique({
      where: { id },
    });

    if (!exists) {
      throw new NotFoundException(`DocumentType with id ${id} not found`);
    }

    const normalizedDto: UpdateDocumentsTypeDto = { ...dto };
    if (normalizedDto.code !== undefined) {
      const code = typeof normalizedDto.code === 'string' ? normalizedDto.code.trim() : '';
      if (!code) throw new BadRequestException('Ingresá un código para el tipo de documento');
      await this.ensureCodeAvailable(code, id);
      normalizedDto.code = code;
    }
    if (normalizedDto.description !== undefined) {
      const description = typeof normalizedDto.description === 'string' ? normalizedDto.description.trim() : '';
      if (!description) throw new BadRequestException('Ingresá una descripción para el tipo de documento');
      normalizedDto.description = description;
    }
    if (normalizedDto.direction !== undefined && ![1, -1].includes(Number(normalizedDto.direction))) {
      throw new BadRequestException('La dirección debe ser Venta (1) o Compra (-1)');
    }

    const { document_sequence_ids, ...rest } = normalizedDto as any;
    const effectiveCategory = rest.category ?? exists.category;
    const effectiveDirection = rest.direction ?? exists.direction;
    rest.affects_stock = effectiveCategory === 'REMITO';
    if (effectiveCategory !== 'REMITO' || effectiveDirection !== 1) rest.requires_fiscal_authorization = null;

    return this.prisma.$transaction(async (tx) => {
      await tx.document_types.update({
        where: { id },
        data: rest,
      });

      if (document_sequence_ids !== undefined) {
        await this.ensureSequencesAreAvailable(
          Array.from(new Set<string>(document_sequence_ids as string[])),
          id,
        );
        await tx.document_type_sequences.deleteMany({
          where: { document_type_id: id },
        });

        const uniqueIds = [...new Set(document_sequence_ids)];
        if (uniqueIds.length > 0) {
          await tx.document_type_sequences.createMany({
            data: uniqueIds.map((sequenceId: string) => ({
              document_type_id: id,
              sequence_id: sequenceId,
            })),
          });
        }
      }

      return tx.document_types.findUnique({
        where: { id },
        include: {
          document_type_sequences: {
            include: { document_sequences: true },
          },
        },
      });
    });
  }
}
