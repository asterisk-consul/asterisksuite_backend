import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CreateCheckDto } from './dto/create-check.dto';
import { UpdateCheckDto } from './dto/update-check.dto';
import { recalculateBankAccountLedger } from '../bank-accounts/bank-account-ledger';
import { parseLocalDateTime } from '@/common/utils/dates';
import { BankMovementsService } from '../bank-movements/bank-movements.service';
import { IntercompanyTreasuryService } from '../intercompany-treasury/intercompany-treasury.service';
import { requestContext } from '@/common/context/request-context';

@Injectable()
export class ChecksService {
  private readonly logger = new Logger(ChecksService.name);

  constructor(
    private db: PrismaService,
    private bankMovements: BankMovementsService,
    private intercompanyTreasury: IntercompanyTreasuryService,
  ) {}

  private get prisma() {
    return this.db.getClientForCurrentContext();
  }

  private normalizeCheckNumber(value: string) {
    return value.trim().replace(/\s+/g, '').toLocaleUpperCase('en-US');
  }

  private normalizeIssuerName(value: string) {
    return value.trim().toLocaleLowerCase('es-AR').replace(/[\s\p{P}]+/gu, '');
  }

  private normalizeIssuerId(value?: string | null) {
    return (value ?? '').replace(/[^a-z0-9]/gi, '').toLocaleUpperCase('en-US');
  }

  private async resolveCurrentCompanyIssuer() {
    const companyId = requestContext.getStore()?.companyId;
    if (!companyId) throw new BadRequestException('No se pudo resolver la empresa activa');

    const company = await this.db.getDefaultClient().companies.findFirst({
      where: { id: companyId, deleted_at: null },
      select: { name: true, tax_id: true },
    });
    if (!company?.name?.trim()) throw new NotFoundException('No se encontraron los datos de la empresa activa');

    return { issuer_name: company.name.trim(), issuer_id: company.tax_id?.trim() || null };
  }

  async getCurrentCompanyIssuer() {
    return this.resolveCurrentCompanyIssuer();
  }

  private async assertUniqueCheckNumber(
    tx: any,
    input: { checkNumber: string; issuerName: string; issuerId?: string | null; excludeId?: string },
  ) {
    const numberKey = this.normalizeCheckNumber(input.checkNumber);
    const issuerNameKey = this.normalizeIssuerName(input.issuerName);
    const issuerIdKey = this.normalizeIssuerId(input.issuerId);
    if (!numberKey) throw new BadRequestException('Ingresá el número del cheque');
    if (!issuerNameKey) throw new BadRequestException('Ingresá el emisor del cheque');

    const lockKeys = [
      `check-number:name:${issuerNameKey}:${numberKey}`,
      ...(issuerIdKey ? [`check-number:id:${issuerIdKey}:${numberKey}`] : []),
    ].sort();
    for (const lockKey of lockKeys) {
      // La función de lock devuelve `void`, que Prisma no puede deserializar.
      // La CTE la ejecuta dentro de la transacción y devuelve un booleano compatible.
      await tx.$queryRaw`
        WITH acquired AS (
          SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
        )
        SELECT TRUE AS locked FROM acquired
      `;
    }

    const duplicates = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM tenant.checks
      WHERE deleted_at IS NULL
        AND (${input.excludeId ?? null}::uuid IS NULL OR id <> ${input.excludeId ?? null}::uuid)
        AND regexp_replace(upper(check_number), '[[:space:]]+', '', 'g') = ${numberKey}
        AND (
          (
            ${issuerIdKey} <> ''
            AND regexp_replace(upper(coalesce(issuer_id, '')), '[^A-Z0-9]', '', 'g') <> ''
            AND regexp_replace(upper(coalesce(issuer_id, '')), '[^A-Z0-9]', '', 'g') = ${issuerIdKey}
          )
          OR (
            regexp_replace(
              regexp_replace(lower(btrim(issuer_name)), '[[:space:]]+', '', 'g'),
              '[[:punct:]]+', '', 'g'
            ) = ${issuerNameKey}
          )
        )
      LIMIT 1
    `;
    if (duplicates.length) {
      throw new BadRequestException(`Ya existe un cheque con el número ${input.checkNumber.trim()} para el mismo emisor.`);
    }
  }

  private argentinaDateStart(value = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(value);
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
    return new Date(Date.UTC(Number(part('year')), Number(part('month')) - 1, Number(part('day'))));
  }

  private async validateBankAccount(bankAccountId: string | undefined, currencyCode: string) {
    if (!bankAccountId) return;
    const account = await this.prisma.bank_accounts.findFirst({
      where: { id: bankAccountId, deleted_at: null },
      select: { active: true, currency_code: true },
    });
    if (!account) throw new NotFoundException('Cuenta bancaria no encontrada');
    if (!account.active) throw new BadRequestException('La cuenta bancaria seleccionada está inactiva');
    if (account.currency_code !== currencyCode) {
      throw new BadRequestException('La moneda del cheque debe coincidir con la moneda de la cuenta bancaria');
    }
  }

  private async validateCreditBankConcept(bankConceptId: string | null | undefined) {
    if (!bankConceptId) return;
    const concept = await this.prisma.bank_concepts.findFirst({
      where: { id: bankConceptId, deleted_at: null, is_active: true },
      select: { id: true, nature: true, affects_balance: true },
    });
    if (!concept) throw new NotFoundException('Concepto bancario no encontrado o inactivo');
    if (concept.nature !== 'CREDIT' || !concept.affects_balance) {
      throw new BadRequestException('El concepto de acreditación debe ser de naturaleza crédito y afectar el saldo bancario');
    }
  }

  private async validateBankTarget(input: {
    localId?: string | null;
    companyId?: string | null;
    externalId?: string | null;
    currencyCode: string;
    use: 'PAYMENT' | 'COLLECTION';
  }) {
    if (Boolean(input.companyId) !== Boolean(input.externalId)) {
      throw new BadRequestException('La cuenta compartida requiere empresa titular y cuenta bancaria');
    }
    if (input.localId && input.companyId) {
      throw new BadRequestException('Elegí una cuenta local o compartida, no ambas');
    }
    if (input.localId) return this.validateBankAccount(input.localId, input.currencyCode);
    if (!input.companyId || !input.externalId) return;
    const share = await this.intercompanyTreasury.validateUse(input.companyId, 'BANK_ACCOUNT', input.externalId, input.use);
    const owner = this.db.getTenantClient(share.owner_company.schema_name!);
    const account = await owner.bank_accounts.findFirst({
      where: { id: input.externalId, active: true, deleted_at: null },
      select: { currency_code: true },
    });
    if (!account || account.currency_code !== input.currencyCode) {
      throw new BadRequestException('La cuenta compartida no está activa o su moneda no coincide con el cheque');
    }
  }

  async create(dto: CreateCheckDto, userId: string) {
    const isOwn = dto.is_own ?? false;
    const checkFormat = dto.check_format ?? 'PAPER';
    const companyIssuer = isOwn ? await this.resolveCurrentCompanyIssuer() : null;
    const submittedIssuer = {
      issuer_name: dto.issuer_name?.trim() ?? '',
      issuer_id: dto.issuer_id?.trim() || null,
    };
    const customOwnIssuer = Boolean(companyIssuer && submittedIssuer.issuer_name && (
      this.normalizeIssuerName(submittedIssuer.issuer_name) !== this.normalizeIssuerName(companyIssuer.issuer_name)
      || this.normalizeIssuerId(submittedIssuer.issuer_id) !== this.normalizeIssuerId(companyIssuer.issuer_id)
    ));
    const issuer = isOwn
      ? customOwnIssuer ? submittedIssuer : companyIssuer!
      : submittedIssuer;
    if (!issuer.issuer_name) throw new BadRequestException('El nombre del emisor es obligatorio para un cheque de terceros');
    const hasSharedTarget = Boolean(dto.bank_account_company_id || dto.bank_account_external_id);
    const hasCompleteSharedTarget = Boolean(dto.bank_account_company_id && dto.bank_account_external_id);
    if (isOwn && !dto.bank_account_id && !(dto.bank_account_company_id && dto.bank_account_external_id)) {
      throw new BadRequestException('Seleccioná la cuenta bancaria que se debitará para el cheque propio');
    }
    if (!isOwn && hasSharedTarget && checkFormat !== 'ECHEQ') {
      throw new BadRequestException('La cuenta compartida se elige al depositar el cheque de terceros');
    }
    if (isOwn && (dto.bank_concept_id || dto.bank_concept_external_id)) {
      throw new BadRequestException('El concepto bancario de acreditación solo corresponde a eCheq recibidos de terceros');
    }
    if (!isOwn && checkFormat === 'ECHEQ') {
      if (!dto.bank_account_id && !hasCompleteSharedTarget) {
        throw new BadRequestException('Elegí una cuenta bancaria local o compartida donde se acreditará el eCheq al vencimiento');
      }
      if (hasSharedTarget && dto.bank_concept_id) {
        throw new BadRequestException('Para una cuenta compartida elegí un concepto bancario de la empresa titular');
      }
      if (!hasSharedTarget && dto.bank_concept_external_id) {
        throw new BadRequestException('El concepto bancario externo solo se puede usar con una cuenta compartida');
      }
      if (hasSharedTarget && dto.bank_concept_external_id) {
        await this.intercompanyTreasury.validateAvailableCreditConcept(
          dto.bank_account_company_id!, dto.bank_account_external_id!, dto.bank_concept_external_id,
        );
      } else {
        await this.validateCreditBankConcept(dto.bank_concept_id);
      }
    } else if (dto.bank_concept_id || dto.bank_concept_external_id) {
      throw new BadRequestException('El concepto bancario solo se puede asociar a un eCheq recibido de terceros');
    }
    await this.validateBankTarget({
      localId: dto.bank_account_id, companyId: dto.bank_account_company_id,
      externalId: dto.bank_account_external_id, currencyCode: dto.currency_code,
      use: dto.is_own ? 'PAYMENT' : 'COLLECTION',
    });
    return this.prisma.$transaction(async (tx) => {
      await this.assertUniqueCheckNumber(tx, {
        checkNumber: dto.check_number,
        issuerName: issuer.issuer_name,
        issuerId: issuer.issuer_id,
      });

      return tx.checks.create({
        data: {
          payment_id: dto.payment_id,
          bank_account_id: dto.bank_account_id,
          bank_account_company_id: dto.bank_account_company_id,
          bank_account_external_id: dto.bank_account_external_id,
          check_number: dto.check_number.trim(),
          bank_name: dto.bank_name,
          bank_branch: dto.bank_branch,
          account_number: dto.account_number,
          issuer_name: issuer.issuer_name,
          issuer_id: issuer.issuer_id,
          amount: dto.amount,
          available_amount: dto.amount,
          currency_code: dto.currency_code,
          issue_date: new Date(dto.issue_date),
          due_date: new Date(dto.due_date),
          is_own: isOwn,
          notes: dto.notes,
          payment_date: dto.payment_date ? new Date(dto.payment_date) : null,
          status: 'PENDING',
          check_format: checkFormat,
          bank_concept_id: !isOwn && checkFormat === 'ECHEQ' && !hasSharedTarget ? dto.bank_concept_id ?? null : null,
          bank_concept_external_id: !isOwn && checkFormat === 'ECHEQ' && hasSharedTarget ? dto.bank_concept_external_id ?? null : null,
          created_by: userId,
        },
      });
    });
  }

  /**
   * Acredita eCheq recibidos vencidos. Se ejecuta en el cliente tenant entregado
   * por el scheduler y bloquea cada cheque para que dos instancias no dupliquen
   * el movimiento bancario.
   */
  async autoAccreditDueEchecks(
    prisma: any,
    throughDate: Date,
    notificationAudience?: { memberIds: Set<string>; administratorIds: string[] },
  ) {
    const batchSize = 100;
    let afterId: string | undefined;
    let accredited = 0;
    let reconciled = 0;
    let skipped = 0;
    let failed = 0;

    while (true) {
      const candidates = await prisma.checks.findMany({
        where: {
          check_format: 'ECHEQ',
          is_own: false,
          status: { in: ['PENDING', 'CONFIRMED'] },
          due_date: { lte: throughDate },
          OR: [
            { bank_account_id: { not: null }, bank_account_company_id: null, bank_account_external_id: null },
            { bank_account_id: null, bank_account_company_id: { not: null }, bank_account_external_id: { not: null } },
          ],
          deleted_at: null,
          ...(afterId ? { id: { gt: afterId } } : {}),
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      if (!candidates.length) break;

      for (const candidate of candidates) {
        try {
          const result = await prisma.$transaction(async (tx: any) => {
            await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${candidate.id}::uuid FOR UPDATE`;
            const check = await tx.checks.findFirst({
              where: {
                id: candidate.id,
                check_format: 'ECHEQ',
                is_own: false,
                status: { in: ['PENDING', 'CONFIRMED'] },
                due_date: { lte: throughDate },
                deleted_at: null,
              },
            });
            if (!check) return 'SKIPPED';

            const amount = Number(check.available_amount ?? check.amount);
            if (!Number.isFinite(amount) || amount <= 0) return 'SKIPPED';

            if (check.bank_account_company_id && check.bank_account_external_id) {
              const sourceCompanyId = requestContext.getStore()?.companyId;
              if (!sourceCompanyId) throw new BadRequestException('No se pudo resolver la empresa del eCheq');
              await this.intercompanyTreasury.applyUsage({
                ownerCompanyId: check.bank_account_company_id,
                fundType: 'BANK_ACCOUNT',
                fundId: check.bank_account_external_id,
                sourceType: 'check',
                sourceId: check.id,
                operationType: 'COLLECTION',
                amount,
                currencyCode: check.currency_code,
                date: check.due_date,
                description: `eCheq #${check.check_number} acreditado automáticamente al vencimiento`,
                userId: null,
                bankConceptId: check.bank_concept_external_id,
              });
              await tx.checks.update({
                where: { id: check.id },
                data: {
                  status: 'CLEARED', available_amount: 0,
                  deposit_date: check.due_date, clearing_date: check.due_date,
                  updated_at: new Date(),
                },
              });
              return 'ACCREDITED';
            }

            const bankAccountId = check.bank_account_id;
            if (!bankAccountId) return 'SKIPPED';

            const account = await tx.bank_accounts.findFirst({
              where: { id: bankAccountId, active: true, deleted_at: null },
              select: { id: true, currency_code: true },
            });
            if (!account || account.currency_code !== check.currency_code) {
              throw new BadRequestException('La cuenta de acreditación del eCheq está inactiva o tiene otra moneda');
            }

            const [lastCredit, lastReversal] = await Promise.all([
              tx.bank_account_movements.findFirst({
                where: {
                  reference_type: 'check', reference_id: check.id,
                  type: 'COLLECTION', deleted_at: null,
                },
                select: { id: true, created_at: true },
                orderBy: { created_at: 'desc' },
              }),
              tx.bank_account_movements.findFirst({
                where: {
                  reference_type: 'check_reversal', reference_id: check.id,
                  deleted_at: null,
                },
                select: { id: true, created_at: true },
                orderBy: { created_at: 'desc' },
              }),
            ]);
            if (lastCredit && (!lastReversal || lastCredit.created_at > lastReversal.created_at)) {
              await tx.checks.update({
                where: { id: check.id },
                data: {
                  status: 'CLEARED', available_amount: 0,
                  deposit_date: check.due_date, clearing_date: check.due_date,
                  updated_at: new Date(),
                },
              });
              return 'RECONCILED';
            }

            await this.bankMovements.addMovement({
              bankAccountId,
              conceptId: check.bank_concept_id,
              type: 'COLLECTION',
              nature: 'CREDIT',
              amount,
              currencyCode: check.currency_code,
              exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
              rateType: check.rate_type ?? null,
              convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
              description: `eCheq #${check.check_number} acreditado automáticamente al vencimiento`,
              referenceType: 'check',
              referenceId: check.id,
              paymentId: check.payment_id,
              date: check.due_date,
              userId: null,
            }, tx);
            await this.bankMovements.addAutomaticBankTax({
              bankAccountId,
              sourceNature: 'CREDIT',
              sourceDescription: `eCheq #${check.check_number} acreditado automáticamente`,
              baseAmount: amount,
              currencyCode: check.currency_code,
              exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
              rateType: check.rate_type ?? null,
              convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
              paymentId: check.payment_id,
              referenceType: 'check',
              referenceId: check.id,
              date: check.due_date,
              userId: null,
            }, tx);
            await tx.checks.update({
              where: { id: check.id },
              data: {
                status: 'CLEARED', available_amount: 0,
                deposit_date: check.due_date, clearing_date: check.due_date,
                updated_at: new Date(),
              },
            });
            return 'ACCREDITED';
          }, { timeout: 20_000 });

          if (result === 'ACCREDITED' || result === 'RECONCILED') {
            if (result === 'ACCREDITED') accredited += 1;
            else reconciled += 1;
            try {
              await this.notifyEcheckAccreditation(prisma, candidate.id, result, notificationAudience);
            } catch (notificationError) {
              this.logger.warn(`No se pudo notificar la acreditación automática del eCheq ${candidate.id}: ${String(notificationError)}`);
            }
          } else skipped += 1;
        } catch (error) {
          failed += 1;
          this.logger.warn(`No se pudo acreditar automáticamente el eCheq ${candidate.id}: ${String(error)}`);
          try {
            await this.notifyEcheckAccreditationFailure(prisma, candidate.id, notificationAudience);
          } catch (notificationError) {
            this.logger.warn(`No se pudo notificar el fallo de acreditación del eCheq ${candidate.id}: ${String(notificationError)}`);
          }
        }
      }
      afterId = candidates[candidates.length - 1].id;
    }

    return { accredited, reconciled, skipped, failed };
  }

  private async getEcheckNotificationContext(
    prisma: any,
    checkId: string,
    audience?: { memberIds: Set<string>; administratorIds: string[] },
  ) {
    const check = await prisma.checks.findFirst({
      where: { id: checkId, deleted_at: null },
      select: {
        id: true,
        check_number: true,
        due_date: true,
        created_by: true,
        payment: { select: { created_by: true } },
        payment_allocations: { select: { payment: { select: { created_by: true } } } },
        bank_account_company_id: true,
        bank_account: { select: { bank_name: true, name: true } },
      },
    });
    if (!check || !audience) return null;

    const creators = [
      check.created_by,
      check.payment?.created_by,
      ...check.payment_allocations.map((allocation: any) => allocation.payment?.created_by),
    ].filter((userId): userId is string => Boolean(userId) && audience.memberIds.has(userId));
    const recipients = [...new Set([...audience.administratorIds, ...creators])];
    if (!recipients.length) return null;

    const accountName = check.bank_account
      ? [check.bank_account.bank_name, check.bank_account.name].filter(Boolean).join(' · ')
      : check.bank_account_company_id ? 'la cuenta bancaria compartida' : 'la cuenta bancaria seleccionada';
    return { check, recipients, accountName };
  }

  private async upsertEcheckNotification(
    prisma: any,
    context: { check: any; recipients: string[] },
    type: 'CHECK_ACCREDITED' | 'CHECK_ACCREDITATION_FAILED',
    title: string,
    message: string,
  ) {
    for (const recipientUserId of context.recipients) {
      const existing = await prisma.user_notifications.findFirst({
        where: {
          recipient_user_id: recipientUserId,
          type,
          target_type: type,
          target_id: context.check.id,
        },
        select: { id: true },
      });
      const notificationData = {
        actor_user_id: null,
        type,
        title,
        message,
        target_path: `/erp/treasury/checks/${context.check.id}/edit`,
        target_type: type,
        target_id: context.check.id,
      };
      if (existing) {
        await prisma.user_notifications.update({ where: { id: existing.id }, data: notificationData });
      } else {
        await prisma.user_notifications.create({
          data: {
            ...notificationData,
            recipient_user_id: recipientUserId,
            created_at: new Date(),
            read_at: null,
          },
        });
      }
    }
  }

  private async notifyEcheckAccreditation(
    prisma: any,
    checkId: string,
    result: 'ACCREDITED' | 'RECONCILED',
    audience?: { memberIds: Set<string>; administratorIds: string[] },
  ) {
    const context = await this.getEcheckNotificationContext(prisma, checkId, audience);
    if (!context) return;

    const dueDate = context.check.due_date.toISOString().slice(0, 10);
    const title = result === 'ACCREDITED' ? 'Movimiento de eCheq registrado en Asterisk' : 'Movimiento existente vinculado al eCheq';
    const message = result === 'ACCREDITED'
      ? `Asterisk registró el movimiento de crédito del eCheq #${context.check.check_number} en ${context.accountName}, con fecha ${dueDate}. Esto confirma el registro en el sistema; verificá el extracto para confirmar el impacto efectivo del banco.`
      : `Asterisk encontró un movimiento de crédito existente para el eCheq #${context.check.check_number} y lo marcó como cobrado. Verificá que corresponda al extracto de ${context.accountName}.`;

    await this.upsertEcheckNotification(prisma, context, 'CHECK_ACCREDITED', title, message);
    await prisma.user_notifications.deleteMany({
      where: {
        type: 'CHECK_ACCREDITATION_FAILED',
        target_type: 'CHECK_ACCREDITATION_FAILED',
        target_id: checkId,
      },
    });
  }

  private async notifyEcheckAccreditationFailure(
    prisma: any,
    checkId: string,
    audience?: { memberIds: Set<string>; administratorIds: string[] },
  ) {
    const context = await this.getEcheckNotificationContext(prisma, checkId, audience);
    if (!context) return;
    await this.upsertEcheckNotification(
      prisma,
      context,
      'CHECK_ACCREDITATION_FAILED',
      'No se registró el movimiento del eCheq',
      `El eCheq #${context.check.check_number} sigue pendiente y no se registró el movimiento. Revisá ${context.accountName} y la configuración del cheque. Si continúa, consultá a un administrador.`,
    );
  }

  async findAvailable(isOwn?: boolean, forCollection = false, forPayment = false) {
    if (forCollection || forPayment) {
      const associationType = forCollection ? 'COLLECTION' : 'PAYMENT';
      const candidates = await this.prisma.checks.findMany({
        where: {
          deleted_at: null,
          ...(forCollection ? { is_own: false } : isOwn !== undefined ? { is_own: isOwn } : {}),
          OR: [
            {
              status: 'PENDING',
              OR: [{ available_amount: null }, { available_amount: { gt: 0 } }],
            },
            {
              status: 'CONFIRMED',
              OR: [{ available_amount: null }, { available_amount: { gt: 0 } }],
            },
            // La asociación financiera es independiente del movimiento del
            // cheque. Un cheque de tercero acreditado puede documentar el otro
            // lado del circuito sin volver a cartera ni repetir el banco.
            { status: 'CLEARED', is_own: false },
          ],
        },
        orderBy: { due_date: 'asc' },
        include: {
          payment: { select: { id: true, type: true, status: true, deleted_at: true } },
          payment_allocations: {
            select: {
              payment: { select: { id: true, type: true, status: true, deleted_at: true } },
            },
          },
          bank_account: {
            select: { id: true, name: true, bank_name: true, currency_code: true },
          },
          bank_concept: { select: { id: true, code: true, name: true, nature: true } },
        },
      });

      return candidates.filter((check) => {
        const hasActiveSameTypePayment = [check.payment, ...check.payment_allocations.map((allocation) => allocation.payment)]
          .some((payment) => payment?.type === associationType
            && !payment.deleted_at
            && !['CANCELLED', 'REVERSED'].includes(payment.status));
        return !hasActiveSameTypePayment;
      });
    }

    const where: Record<string, any> = {
      deleted_at: null,
      status: 'PENDING',
      // Con aplicación parcial: disponible si nunca se usó (null) o le queda saldo
      AND: [
        {
          OR: [
            { available_amount: null },
            { available_amount: { gt: 0 } },
          ],
        },
      ],
    };
    // Sin isOwn → devolver propios y de terceros
    if (isOwn !== undefined) where.is_own = isOwn;

    return this.prisma.checks.findMany({
      where,
      orderBy: { due_date: 'asc' },
      include: {
        bank_account: {
          select: { id: true, name: true, bank_name: true, currency_code: true },
        },
        bank_concept: { select: { id: true, code: true, name: true, nature: true } },
      },
    });
  }

  async findAll(filters?: {
    status?: string;
    is_own?: boolean;
    bank_name?: string;
    due_before?: string;
  }) {
    const where: Record<string, any> = { deleted_at: null };

    if (filters?.status) where.status = filters.status;
    if (filters?.is_own !== undefined) where.is_own = filters.is_own;
    if (filters?.bank_name) where.bank_name = { contains: filters.bank_name, mode: 'insensitive' };
    if (filters?.due_before) {
      where.due_date = { lte: new Date(filters.due_before) };
    }
    return this.prisma.checks.findMany({
      where,
      // La cartera general muestra primero los cheques cargados recientemente.
      // Los listados operativos por vencimiento conservan su orden específico.
      orderBy: { created_at: 'desc' },
      include: {
        payment: {
          select: {
            id: true,
            number: true,
            type: true,
            status: true,
            deleted_at: true,
            amount: true,
            party_id: true,
            party_type: true,
            party: { select: { id: true, name: true, type: true } },
          },
        },
        payment_allocations: {
          select: {
            amount_applied: true,
            payment: {
              select: {
                id: true,
                number: true,
                type: true,
                status: true,
                deleted_at: true,
                amount: true,
                party_id: true,
                party_type: true,
                party: { select: { id: true, name: true, type: true } },
              },
            },
          },
        },
        bank_account: {
          select: { id: true, name: true, bank_name: true, currency_code: true },
        },
        bank_concept: { select: { id: true, code: true, name: true, nature: true } },
      },
    });
  }

  async releaseInactivePaymentLink(id: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${id}::uuid FOR UPDATE`;
      const check = await tx.checks.findFirst({
        where: { id, deleted_at: null },
        select: { id: true, payment_id: true, status: true },
      });
      if (!check) throw new NotFoundException('Cheque no encontrado');
      if (!check.payment_id) throw new BadRequestException('El cheque ya no tiene un pago asociado');

      await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${check.payment_id}::uuid FOR UPDATE`;
      const payment = await tx.payments.findUnique({
        where: { id: check.payment_id },
        select: { id: true, status: true, deleted_at: true },
      });
      const paymentIsInactive = !payment
        || Boolean(payment.deleted_at)
        || ['CANCELLED', 'REVERSED'].includes(payment.status);
      if (!paymentIsInactive) {
        throw new BadRequestException('Solo se puede liberar el vínculo de un pago anulado, rechazado o eliminado');
      }
      const activeAllocation = await tx.payment_checks.findFirst({
        where: {
          check_id: id,
          payment_id: { not: check.payment_id },
          payment: {
            deleted_at: null,
            status: { notIn: ['CANCELLED', 'REVERSED'] },
          },
        },
        select: { payment_id: true },
      });
      if (activeAllocation) {
        throw new BadRequestException('El cheque todavía está asociado a otro pago o cobro activo');
      }
      return tx.checks.update({
        where: { id },
        data: {
          payment_id: null,
          ...(check.status === 'CONFIRMED' ? { status: 'PENDING', confirmed_by: null, confirmed_at: null } : {}),
          updated_at: new Date(),
          updated_by: userId,
        },
      });
    });
  }

  async findOne(id: string) {
    const check = await this.prisma.checks.findFirst({
      where: { id, deleted_at: null },
      include: {
        payment: {
          select: {
            id: true,
            number: true,
            type: true,
            status: true,
            deleted_at: true,
            amount: true,
            party_id: true,
            party_type: true,
            party: { select: { id: true, name: true, type: true } },
          },
        },
        payment_allocations: {
          select: {
            amount_applied: true,
            payment: {
              select: {
                id: true,
                number: true,
                type: true,
                status: true,
                deleted_at: true,
                amount: true,
                party_id: true,
                party_type: true,
                party: { select: { id: true, name: true, type: true } },
              },
            },
          },
        },
        bank_account: {
          select: { id: true, name: true, bank_name: true, currency_code: true },
        },
        bank_concept: { select: { id: true, code: true, name: true, nature: true } },
      },
    });
    if (!check) throw new NotFoundException('Cheque no encontrado');
    return check;
  }

  async update(id: string, dto: UpdateCheckDto, userId: string) {
    const check = await this.findOne(id);

    const isAssociatedToPayment = Boolean(check.payment_id) || (check.payment_allocations?.length ?? 0) > 0;
    if (isAssociatedToPayment || check.status === 'CLEARED') {
      throw new BadRequestException(
        isAssociatedToPayment
          ? 'No se puede editar un cheque asociado a un pago. Consultá sus datos desde la vista de solo lectura.'
          : 'No se puede editar un cheque ya cobrado o debitado. Consultá sus datos desde la vista de solo lectura.',
      );
    }

    if (dto.status !== undefined) {
      throw new BadRequestException('El estado del cheque se actualiza mediante sus acciones de pago, depósito, débito o rechazo');
    }

    const bankTargetChanged = dto.bank_account_id !== undefined
      || dto.bank_account_company_id !== undefined || dto.bank_account_external_id !== undefined;
    const nextFormat = dto.check_format ?? check.check_format ?? 'PAPER';
    const nextConceptId = dto.bank_concept_id !== undefined ? dto.bank_concept_id : check.bank_concept_id;
    const nextExternalConceptId = dto.bank_concept_external_id !== undefined
      ? dto.bank_concept_external_id
      : check.bank_concept_external_id;
    const formatChanged = nextFormat !== check.check_format;
    const conceptChanged = nextConceptId !== check.bank_concept_id || nextExternalConceptId !== check.bank_concept_external_id;
    if ((bankTargetChanged || formatChanged || conceptChanged) && check.status === 'CLEARED') {
      throw new BadRequestException('No se puede cambiar el tipo, la cuenta ni el concepto de un cheque ya cobrado o debitado');
    }
    const selectingLocal = Boolean(dto.bank_account_id);
    const selectingShared = Boolean(dto.bank_account_company_id || dto.bank_account_external_id);
    if (selectingLocal && selectingShared) {
      throw new BadRequestException('Elegí una cuenta local o compartida, no ambas');
    }
    const target = {
      localId: selectingShared ? null : dto.bank_account_id !== undefined ? dto.bank_account_id : check.bank_account_id,
      companyId: selectingLocal ? null : dto.bank_account_company_id !== undefined ? dto.bank_account_company_id : check.bank_account_company_id,
      externalId: selectingLocal ? null : dto.bank_account_external_id !== undefined ? dto.bank_account_external_id : check.bank_account_external_id,
    };
    if (check.is_own && !target.localId && !(target.companyId && target.externalId)) {
      throw new BadRequestException('El cheque propio debe tener una cuenta bancaria a debitar');
    }
    if (!check.is_own && nextFormat === 'ECHEQ') {
      if (!target.localId && !(target.companyId && target.externalId)) {
        throw new BadRequestException('El eCheq recibido requiere una cuenta bancaria local o compartida para su acreditación automática');
      }
      if (target.companyId && nextConceptId) {
        throw new BadRequestException('Para una cuenta compartida elegí un concepto bancario de la empresa titular');
      }
      if (!target.companyId && nextExternalConceptId) {
        throw new BadRequestException('El concepto bancario externo solo se puede usar con una cuenta compartida');
      }
      if (target.companyId && nextExternalConceptId) {
        await this.intercompanyTreasury.validateAvailableCreditConcept(target.companyId, target.externalId!, nextExternalConceptId);
      } else {
        await this.validateCreditBankConcept(nextConceptId);
      }
    } else if (nextConceptId || nextExternalConceptId) {
      throw new BadRequestException('El concepto bancario solo se puede asociar a un eCheq recibido de terceros');
    }
    await this.validateBankTarget({ ...target, currencyCode: dto.currency_code ?? check.currency_code, use: check.is_own ? 'PAYMENT' : 'COLLECTION' });

    const data: Record<string, any> = {
      updated_at: new Date(),
      updated_by: userId,
    };

    if (dto.check_number !== undefined) data.check_number = dto.check_number.trim();
    if (dto.check_format !== undefined) data.check_format = nextFormat;
    if (formatChanged || conceptChanged || dto.bank_concept_id !== undefined || dto.bank_concept_external_id !== undefined) {
      data.bank_concept_id = !check.is_own && nextFormat === 'ECHEQ' && !target.companyId ? nextConceptId ?? null : null;
      data.bank_concept_external_id = !check.is_own && nextFormat === 'ECHEQ' && target.companyId ? nextExternalConceptId ?? null : null;
    }
    if (dto.issue_date !== undefined) data.issue_date = new Date(dto.issue_date);
    if (dto.currency_code !== undefined) data.currency_code = dto.currency_code;
    if (dto.bank_name !== undefined && dto.bank_name !== '') data.bank_name = dto.bank_name;
    if (bankTargetChanged) {
      data.bank_account_id = target.localId;
      data.bank_account_company_id = target.companyId;
      data.bank_account_external_id = target.externalId;
    }
    if (dto.bank_branch !== undefined) data.bank_branch = dto.bank_branch;
    if (dto.account_number !== undefined) data.account_number = dto.account_number;
    let issuer: { issuer_name: string; issuer_id: string | null };
    if (!check.is_own) {
      issuer = {
        issuer_name: dto.issuer_name?.trim() || check.issuer_name,
        issuer_id: dto.issuer_id !== undefined ? dto.issuer_id.trim() || null : check.issuer_id,
      };
    } else if (dto.issuer_name === undefined && dto.issuer_id === undefined) {
      // Una actualización parcial que no modifica el emisor conserva los datos guardados.
      issuer = { issuer_name: check.issuer_name, issuer_id: check.issuer_id };
    } else {
      const companyIssuer = await this.resolveCurrentCompanyIssuer();
      const submittedIssuer = {
        issuer_name: dto.issuer_name?.trim() || check.issuer_name,
        issuer_id: dto.issuer_id !== undefined ? dto.issuer_id.trim() || null : check.issuer_id,
      };
      const customOwnIssuer = this.normalizeIssuerName(submittedIssuer.issuer_name) !== this.normalizeIssuerName(companyIssuer.issuer_name)
        || this.normalizeIssuerId(submittedIssuer.issuer_id) !== this.normalizeIssuerId(companyIssuer.issuer_id);
      issuer = customOwnIssuer ? submittedIssuer : companyIssuer;
    }
    data.issuer_name = issuer.issuer_name;
    data.issuer_id = issuer.issuer_id;
    if (dto.due_date) {
      data.due_date = new Date(dto.due_date);
      data.notification_sent = false;
    }
    if (dto.notes !== undefined) data.notes = dto.notes;
    if (dto.payment_date) data.payment_date = new Date(dto.payment_date);
    if (dto.deposit_date) data.deposit_date = new Date(dto.deposit_date);
    if (dto.clearing_date) data.clearing_date = new Date(dto.clearing_date);

    // Cambio de monto: ajustar el saldo disponible coherentemente
    if (dto.amount !== undefined && Number(dto.amount) !== Number(check.amount)) {
      const appliedTotal = await this.prisma.payment_checks.aggregate({
        where: { check_id: id },
        _sum: { amount_applied: true },
      });
      const applied = appliedTotal._sum.amount_applied?.toNumber() ?? 0;
      const newAmount = Number(dto.amount);
      if (newAmount < applied) {
        throw new BadRequestException(
          `El cheque tiene ${applied.toFixed(2)} aplicado(s) en pagos; el nuevo monto no puede ser menor`,
        );
      }
      data.amount = newAmount;
      if (check.available_amount == null) {
        // Nunca usado: el disponible pasa a ser el nuevo monto
        data.available_amount = newAmount;
      } else {
        // Parcialmente usado: ajustar por la diferencia
        data.available_amount = Number((Number(check.available_amount) + (newAmount - Number(check.amount))).toFixed(2));
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${id}::uuid FOR UPDATE`;
      const current = await tx.checks.findFirst({
        where: { id, deleted_at: null },
        select: { payment_id: true, status: true, payment_allocations: { select: { check_id: true } } },
      });
      if (!current) throw new NotFoundException('Cheque no encontrado');
      if (current.payment_id || current.payment_allocations.length > 0 || current.status === 'CLEARED') {
        throw new BadRequestException('El cheque fue asociado a un pago o liquidado mientras se editaba. Volvé a cargarlo para consultar sus datos.');
      }
      await this.assertUniqueCheckNumber(tx, {
        checkNumber: data.check_number ?? check.check_number,
        issuerName: issuer.issuer_name,
        issuerId: issuer.issuer_id,
        excludeId: id,
      });
      await tx.checks.update({ where: { id }, data });
    });

    return this.findOne(id);
  }

  async clear(id: string, userId: string) {
    const check = await this.findOne(id);
    if (check.is_own) {
      throw new BadRequestException('Los cheques propios se debitan manualmente desde la cuenta asociada');
    }
    if (check.check_format === 'ECHEQ') {
      throw new BadRequestException('El eCheq se acredita automáticamente en la cuenta indicada al llegar su vencimiento');
    }
    if (!['PENDING', 'CONFIRMED'].includes(check.status)) {
      throw new BadRequestException('Solo se pueden cobrar cheques pendientes o confirmados');
    }
    if (!check.bank_account_id) {
      throw new BadRequestException('El cheque no tiene cuenta bancaria asociada. Editá el cheque y asignale una cuenta.');
    }

    const bankAccount = await this.prisma.bank_accounts.findUnique({
      where: { id: check.bank_account_id },
    });
    if (!bankAccount) {
      throw new NotFoundException('Cuenta bancaria no encontrada');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.checks.update({
        where: { id },
        data: {
          status: 'CLEARED',
          clearing_date: new Date(),
          updated_at: new Date(),
          updated_by: userId,
        },
      });

      await this.bankMovements.addMovement(
        {
          bankAccountId: check.bank_account_id!,
          type: 'COLLECTION',
          nature: 'CREDIT',
          amount: Number(check.amount),
          currencyCode: check.currency_code,
          exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
          rateType: check.rate_type ?? null,
          convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
          description: `Cheque #${check.check_number} acreditado`,
          referenceType: 'check',
          referenceId: check.id,
          paymentId: check.payment_id,
          date: new Date(),
          userId,
        },
        tx,
      );
      await this.bankMovements.addAutomaticBankTax({
        bankAccountId: check.bank_account_id!,
        baseAmount: Number(check.amount),
        sourceNature: 'CREDIT',
        sourceDescription: `Cheque #${check.check_number} acreditado`,
        currencyCode: check.currency_code,
        exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
        rateType: check.rate_type ?? null,
        convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
        paymentId: check.payment_id,
        referenceType: 'check',
        referenceId: check.id,
        date: new Date(),
        userId,
      }, tx);
    });

    return this.findOne(id);
  }

  async deposit(id: string, dto: {
    bank_account_id?: string;
    bank_account_company_id?: string;
    bank_account_external_id?: string;
    amount?: number;
    date?: string;
  }, userId: string) {
    const check = await this.findOne(id);
    if (check.is_own) {
      throw new BadRequestException('Los cheques propios se debitan manualmente desde la cuenta asociada');
    }
    if (check.check_format === 'ECHEQ') {
      throw new BadRequestException('El eCheq se acredita automáticamente en la cuenta indicada al llegar su vencimiento');
    }
    if (!['PENDING', 'CONFIRMED'].includes(check.status)) {
      throw new BadRequestException('Solo se pueden depositar cheques pendientes o confirmados');
    }

    const depositAmount = Number(check.available_amount ?? check.amount);
    if (!Number.isFinite(depositAmount) || depositAmount <= 0) {
      throw new BadRequestException('El cheque no tiene importe disponible para depositar');
    }
    const effectiveDate = dto.date ? parseLocalDateTime(dto.date) : new Date();
    if (dto.amount !== undefined && Math.abs(Number(dto.amount) - depositAmount) > 0.01) {
      throw new BadRequestException('El depósito debe corresponder al valor disponible completo del cheque');
    }
    if (!dto.bank_account_id && !dto.bank_account_company_id) {
      throw new BadRequestException('Seleccioná una cuenta bancaria para depositar el cheque');
    }
    await this.validateBankTarget({
      localId: dto.bank_account_id, companyId: dto.bank_account_company_id,
      externalId: dto.bank_account_external_id, currencyCode: check.currency_code, use: 'COLLECTION',
    });

    if (dto.bank_account_company_id && dto.bank_account_external_id) {
      const sourceCompanyId = requestContext.getStore()?.companyId;
      if (!sourceCompanyId) throw new BadRequestException('No se pudo resolver la empresa del cheque');
      let posted = false;
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${id}::uuid FOR UPDATE`;
          const current = await tx.checks.findFirst({ where: { id, deleted_at: null } });
          if (!current || !['PENDING', 'CONFIRMED'].includes(current.status)) {
            throw new BadRequestException('El cheque ya fue procesado');
          }
          await this.intercompanyTreasury.applyUsage({
            ownerCompanyId: dto.bank_account_company_id!, fundType: 'BANK_ACCOUNT',
            fundId: dto.bank_account_external_id!, sourceType: 'check', sourceId: check.id,
            operationType: 'COLLECTION', amount: depositAmount, currencyCode: check.currency_code,
            date: effectiveDate, description: `Depósito cheque #${check.check_number}`, userId,
          });
          posted = true;
          await tx.checks.update({
            where: { id },
            data: {
              status: 'CLEARED', available_amount: 0,
              bank_account_id: null,
              bank_account_company_id: dto.bank_account_company_id,
              bank_account_external_id: dto.bank_account_external_id,
              deposit_date: effectiveDate, clearing_date: effectiveDate,
              updated_at: new Date(), updated_by: userId,
            },
          });
        }, { timeout: 20_000 });
      } catch (error) {
        if (posted) await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'check', check.id, userId);
        throw error;
      }
      return this.findOne(id);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.checks.update({
        where: { id },
        data: {
          status: 'CLEARED',
          available_amount: 0,
          bank_account_id: dto.bank_account_id!,
          bank_account_company_id: null,
          bank_account_external_id: null,
          deposit_date: effectiveDate,
          clearing_date: effectiveDate,
          updated_at: new Date(),
          updated_by: userId,
        },
      });

      await this.bankMovements.addMovement(
        {
          bankAccountId: dto.bank_account_id!,
          type: 'COLLECTION',
          nature: 'CREDIT',
          amount: depositAmount,
          currencyCode: check.currency_code,
          exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
          rateType: check.rate_type ?? null,
          convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
          description: `Cheque #${check.check_number} depositado`,
          referenceType: 'check',
          referenceId: check.id,
          paymentId: check.payment_id,
          date: effectiveDate,
          userId,
        },
        tx,
      );
      await this.bankMovements.addAutomaticBankTax({
        bankAccountId: dto.bank_account_id!,
        sourceNature: 'CREDIT',
        sourceDescription: `Cheque #${check.check_number} depositado`,
        baseAmount: depositAmount,
        currencyCode: check.currency_code,
        exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
        rateType: check.rate_type ?? null,
        convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
        paymentId: check.payment_id,
        referenceType: 'check',
        referenceId: check.id,
        date: effectiveDate,
        userId,
      }, tx);
    });

    return this.findOne(id);
  }

  async collectInCashBox(id: string, cashBoxId: string, userId: string, date?: string) {
    const check = await this.findOne(id);
    if (check.is_own) {
      throw new BadRequestException('Los cheques propios se debitan desde su cuenta bancaria');
    }
    if (check.check_format === 'ECHEQ') {
      throw new BadRequestException('Un eCheq no se cobra en efectivo de caja; se acredita automáticamente en el banco al vencimiento');
    }
    if (!['PENDING', 'CONFIRMED'].includes(check.status)) {
      throw new BadRequestException('Solo se pueden cobrar cheques pendientes o confirmados');
    }

    const cashBox = await this.prisma.cash_boxes.findFirst({
      where: { id: cashBoxId, active: true, deleted_at: null },
      select: {
        id: true,
        currency_code: true,
        current_session_id: true,
        status: true,
        current_session: { select: { status: true } },
      },
    });
    if (!cashBox) throw new NotFoundException('Caja no encontrada o inactiva');
    if (cashBox.status !== 'OPEN' || !cashBox.current_session_id || cashBox.current_session?.status !== 'OPEN') {
      throw new BadRequestException('La caja debe tener una sesión abierta');
    }
    if (cashBox.currency_code !== check.currency_code) {
      throw new BadRequestException('La moneda del cheque no coincide con la moneda de la caja');
    }

    const amount = Number(check.available_amount ?? check.amount);
    const effectiveDate = date ? parseLocalDateTime(date) : new Date();
    await this.prisma.$transaction(async (tx) => {
      const balance = await tx.cash_box_balances.findUnique({
        where: { cash_box_id_currency_code: { cash_box_id: cashBox.id, currency_code: check.currency_code } },
      });
      const before = Number(balance?.balance ?? 0);
      await tx.cash_box_movements.create({
        data: {
          cash_box_id: cashBox.id,
          session_id: cashBox.current_session_id,
          type: 'COLLECTION',
          amount,
          currency_code: check.currency_code,
          exchange_rate: check.exchange_rate,
          rate_type: check.rate_type,
          converted_amount: check.converted_amount,
          balance_before: before,
          balance_after: before + amount,
          description: `Cobro por caja del cheque #${check.check_number}`,
          reference_type: 'check_cash_collection',
          reference_id: check.id,
          payment_id: check.payment_id,
          date: effectiveDate,
          created_by: userId,
        },
      });
      if (balance) {
        await tx.cash_box_balances.update({
          where: { id: balance.id },
          data: { balance: before + amount, updated_at: new Date() },
        });
      } else {
        await tx.cash_box_balances.create({
          data: { cash_box_id: cashBox.id, currency_code: check.currency_code, balance: amount, created_by: userId },
        });
      }
      await tx.cash_box_sessions.update({
        where: { id: cashBox.current_session_id! },
        data: { total_income: { increment: amount }, movement_count: { increment: 1 } },
      });
      await tx.checks.update({
        where: { id: check.id },
        data: {
          status: 'CLEARED',
          available_amount: 0,
          clearing_date: effectiveDate,
          updated_at: new Date(),
          updated_by: userId,
        },
      });
    }, { isolationLevel: 'Serializable' });

    return this.findOne(id);
  }

  async revert(id: string, userId: string) {
    const check = await this.findOne(id);
    if (check.status !== 'CLEARED') {
      throw new BadRequestException('Solo se pueden revertir cheques cobrados o debitados');
    }

    if (check.bank_account_company_id && check.bank_account_external_id) {
      const sourceCompanyId = requestContext.getStore()?.companyId;
      if (!sourceCompanyId) throw new BadRequestException('No se pudo resolver la empresa del cheque');
      const operation = await this.db.getDefaultClient().intercompany_treasury_operations.findFirst({
        where: { source_company_id: sourceCompanyId, source_type: 'check', source_id: id, status: 'COMPLETED' },
        select: { id: true, amount: true },
      });
      if (!operation) throw new BadRequestException('No se encontró el movimiento interempresa del cheque');
      await this.intercompanyTreasury.validateCanReverseUsage(sourceCompanyId, 'check', id, operation.id);
      await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'check', id, userId, operation.id);
      await this.prisma.checks.update({
        where: { id },
        data: {
          status: check.is_own ? 'CONFIRMED' : 'PENDING',
          available_amount: Number(operation.amount),
          deposit_date: null, clearing_date: null, payment_date: null,
          updated_at: new Date(), updated_by: userId,
        },
      });
      return this.findOne(id);
    }

    const cashMovement = await this.prisma.cash_box_movements.findFirst({
      where: {
        reference_id: check.id,
        reference_type: { in: ['check_cash_collection', 'check_cash_payment'] },
        deleted_at: null,
      },
      orderBy: { created_at: 'desc' },
    });
    const bankMovement = await this.prisma.bank_account_movements.findFirst({
      where: {
        reference_type: 'check',
        reference_id: check.id,
        type: check.is_own ? 'CHECK_ISSUED' : 'COLLECTION',
        deleted_at: null,
      },
      orderBy: { created_at: 'desc' },
    });
    const bankTaxMovements = await this.prisma.bank_account_movements.findMany({
      where: { reference_type: 'automatic_bank_tax', reference_id: check.id, deleted_at: null },
      orderBy: { created_at: 'asc' },
    });
    if (!cashMovement && !bankMovement) {
      throw new BadRequestException('No se encontró el movimiento financiero original del cheque');
    }

    const revertAmount = Math.abs(Number(cashMovement?.amount ?? bankMovement?.amount ?? check.amount));

    await this.prisma.$transaction(async (tx) => {
      if (cashMovement) {
        const priorCashReversal = await tx.cash_box_movements.findFirst({
          where: { reference_type: 'check_cash_reversal', reference_id: cashMovement.id, deleted_at: null },
          select: { id: true },
        });
        if (priorCashReversal) throw new BadRequestException('El movimiento de caja ya fue revertido');

        const box = await tx.cash_boxes.findFirst({
          where: { id: cashMovement.cash_box_id, active: true, deleted_at: null },
          include: { current_session: true },
        });
        if (!box || box.status !== 'OPEN' || !box.current_session_id || box.current_session?.status !== 'OPEN') {
          throw new BadRequestException('La caja de origen debe tener una sesión abierta para revertir el cheque');
        }
        const balance = await tx.cash_box_balances.findUnique({
          where: {
            cash_box_id_currency_code: {
              cash_box_id: cashMovement.cash_box_id,
              currency_code: cashMovement.currency_code,
            },
          },
        });
        const before = Number(balance?.balance ?? 0);
        const originalDelta = Number(cashMovement.balance_after) - Number(cashMovement.balance_before);
        const reversalDelta = -originalDelta;
        const after = Number((before + reversalDelta).toFixed(2));
        if (after < 0) throw new BadRequestException('El saldo actual de la caja no alcanza para revertir el cobro');
        const reversalType = reversalDelta < 0 ? 'DEBIT' : 'CREDIT';

        await tx.cash_box_movements.create({
          data: {
            cash_box_id: cashMovement.cash_box_id,
            session_id: box.current_session_id,
            type: reversalType,
            amount: Math.abs(reversalDelta),
            currency_code: cashMovement.currency_code,
            balance_before: before,
            balance_after: after,
            description: `Reversión del cheque #${check.check_number}`,
            reference_type: 'check_cash_reversal',
            reference_id: cashMovement.id,
            bank_account_id: cashMovement.bank_account_id,
            payment_id: cashMovement.payment_id,
            date: new Date(),
            created_by: userId,
          },
        });
        await tx.cash_box_balances.upsert({
          where: {
            cash_box_id_currency_code: {
              cash_box_id: cashMovement.cash_box_id,
              currency_code: cashMovement.currency_code,
            },
          },
          create: {
            cash_box_id: cashMovement.cash_box_id,
            currency_code: cashMovement.currency_code,
            balance: after,
            created_by: userId,
          },
          update: { balance: after, updated_at: new Date(), updated_by: userId },
        });
        await tx.cash_box_sessions.update({
          where: { id: box.current_session_id },
          data: {
            movement_count: { increment: 1 },
            ...(reversalType === 'DEBIT'
              ? { total_expenses: { increment: Math.abs(reversalDelta) } }
              : { total_income: { increment: Math.abs(reversalDelta) } }),
          },
        });
      }

      if (bankMovement) {
        if (!check.bank_account_id) throw new BadRequestException('El cheque no tiene cuenta bancaria asociada');
        const priorBankReversal = await tx.bank_account_movements.findFirst({
          where: { reference_type: 'check_reversal', reference_id: check.id, deleted_at: null },
          select: { id: true },
        });
        if (priorBankReversal) throw new BadRequestException('El movimiento bancario ya fue revertido');

        const operation = await this.bankMovements.openOperation({
          bankAccountId: check.bank_account_id,
          operationType: 'CHECK',
          sourceType: 'check_reversal',
          sourceId: check.id,
          currencyCode: check.currency_code,
          description: `Reversión cheque #${check.check_number}`,
          userId,
        }, tx);
        for (const bankTaxMovement of bankTaxMovements) {
          await this.bankMovements.addMovement({
            bankAccountId: check.bank_account_id,
            operationId: operation.id,
            type: 'ADJUSTMENT',
            nature: Number(bankTaxMovement.amount) < 0 ? 'CREDIT' : 'DEBIT',
            amount: -Number(bankTaxMovement.amount),
            baseAmount: Number(bankTaxMovement.base_amount ?? 0),
            taxAmount: Number(bankTaxMovement.tax_amount ?? 0),
            totalAmount: Math.abs(Number(bankTaxMovement.amount)),
            currencyCode: check.currency_code,
            description: `Reversión impuesto cheque #${check.check_number}`,
            referenceType: 'check_tax_reversal',
            referenceId: check.id,
            date: new Date(),
            userId,
            recalculate: false,
          }, tx);
        }
        await this.bankMovements.addMovement({
          bankAccountId: check.bank_account_id,
          operationId: operation.id,
          type: 'ADJUSTMENT',
          nature: Number(bankMovement.amount) < 0 ? 'CREDIT' : 'DEBIT',
          amount: -Number(bankMovement.amount),
          currencyCode: check.currency_code,
          description: `Reversión cheque #${check.check_number}`,
          referenceType: 'check_reversal',
          referenceId: check.id,
          date: new Date(),
          userId,
          recalculate: false,
        }, tx);

        const fundingMovement = await tx.bank_account_movements.findFirst({
          where: { reference_type: 'check_cash_funding', reference_id: check.id, deleted_at: null },
        });
        if (fundingMovement) {
          await this.bankMovements.addMovement({
            bankAccountId: check.bank_account_id,
            operationId: operation.id,
            type: 'ADJUSTMENT',
            nature: 'DEBIT',
            amount: -Number(fundingMovement.amount),
            currencyCode: check.currency_code,
            description: `Reversión depósito de caja para cheque #${check.check_number}`,
            referenceType: 'check_cash_funding_reversal',
            referenceId: check.id,
            date: new Date(),
            userId,
            recalculate: false,
          }, tx);
        }
        await this.bankMovements.closeOperation(operation.id, tx);
        await recalculateBankAccountLedger(tx, check.bank_account_id);
      }

      await tx.checks.update({
        where: { id },
        data: {
          status: check.is_own ? 'CONFIRMED' : 'PENDING',
          available_amount: revertAmount,
          deposit_date: null,
          clearing_date: null,
          payment_date: null,
          updated_at: new Date(),
          updated_by: userId,
        },
      });
    }, { isolationLevel: 'Serializable' });

    return this.findOne(id);
  }

  async bounce(id: string, userId: string) {
    await this.prisma.checks.update({
      where: { id },
      data: {
        status: 'BOUNCED',
        updated_at: new Date(),
        updated_by: userId,
      },
    });

    return this.findOne(id);
  }

  async confirm(id: string) {
    const check = await this.findOne(id);
    if (!check.is_own) {
      throw new BadRequestException('Los cheques de terceros no se confirman manualmente; se depositan, cobran o aplican a un pago');
    }
    throw new BadRequestException('El cheque propio se confirma automáticamente al confirmar el pago asociado');
  }

  async debitOwnCheck(id: string, debitDate: string, userId: string) {
    const check = await this.findOne(id);
    if (!check.is_own || check.status !== 'CONFIRMED') {
      throw new BadRequestException('Solo se pueden debitar cheques propios confirmados');
    }
    if (!check.bank_account_id && !(check.bank_account_company_id && check.bank_account_external_id)) {
      throw new BadRequestException('El cheque no tiene cuenta bancaria asociada');
    }

    const effectiveDate = parseLocalDateTime(debitDate);
    if (effectiveDate < new Date(check.due_date)) {
      throw new BadRequestException('La fecha efectiva del débito no puede ser anterior al vencimiento del cheque');
    }
    if (effectiveDate > new Date()) {
      throw new BadRequestException('No se puede registrar un débito bancario con fecha futura');
    }
    const amount = Number(check.amount);
    if (check.bank_account_company_id && check.bank_account_external_id) {
      const sourceCompanyId = requestContext.getStore()?.companyId;
      if (!sourceCompanyId) throw new BadRequestException('No se pudo resolver la empresa del cheque');
      let posted = false;
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${id}::uuid FOR UPDATE`;
          const current = await tx.checks.findFirst({ where: { id, deleted_at: null } });
          if (!current || current.status !== 'CONFIRMED') {
            throw new BadRequestException('El cheque ya fue procesado');
          }
          await this.intercompanyTreasury.applyUsage({
            ownerCompanyId: check.bank_account_company_id!, fundType: 'BANK_ACCOUNT',
            fundId: check.bank_account_external_id!, sourceType: 'check', sourceId: check.id,
            operationType: 'PAYMENT', amount, currencyCode: check.currency_code,
            date: effectiveDate, description: `Débito cheque propio #${check.check_number}`, userId,
          });
          posted = true;
          await tx.checks.update({
            where: { id },
            data: {
              status: 'CLEARED', payment_date: effectiveDate, clearing_date: effectiveDate,
              updated_at: new Date(), updated_by: userId,
            },
          });
        }, { timeout: 20_000 });
      } catch (error) {
        if (posted) await this.intercompanyTreasury.reverseUsage(sourceCompanyId, 'check', check.id, userId);
        throw error;
      }
      return this.findOne(id);
    }
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.bank_account_movements.findFirst({
        where: { reference_type: 'check', reference_id: check.id, deleted_at: null },
        select: { id: true },
      });
      if (existing) throw new BadRequestException('El cheque ya tiene un débito bancario registrado');

      const account = await tx.bank_accounts.findUnique({ where: { id: check.bank_account_id! } });
      if (!account?.active) throw new BadRequestException('La cuenta bancaria está inactiva o no existe');
      if (account.currency_code !== check.currency_code) {
        throw new BadRequestException('La moneda del cheque no coincide con la cuenta bancaria');
      }
      const before = Number(account.balance);
      if (before < amount) throw new BadRequestException('Saldo insuficiente para registrar el débito');

      await this.bankMovements.addMovement(
        {
          bankAccountId: check.bank_account_id!,
          type: 'CHECK_ISSUED',
          nature: 'DEBIT',
          amount: -amount,
          currencyCode: check.currency_code,
          exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
          rateType: check.rate_type ?? null,
          convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
          description: `Débito cheque propio #${check.check_number}`,
          referenceType: 'check',
          referenceId: check.id,
          paymentId: check.payment_id,
          date: effectiveDate,
          userId,
        },
        tx,
      );
      await this.bankMovements.addAutomaticBankTax({
        bankAccountId: check.bank_account_id!,
        baseAmount: amount,
        sourceNature: 'DEBIT',
        sourceDescription: `Cheque propio #${check.check_number} debitado`,
        currencyCode: check.currency_code,
        exchangeRate: check.exchange_rate ? Number(check.exchange_rate) : null,
        rateType: check.rate_type ?? null,
        convertedAmount: check.converted_amount ? Number(check.converted_amount) : null,
        paymentId: check.payment_id,
        referenceType: 'check',
        referenceId: check.id,
        date: effectiveDate,
        userId,
      }, tx);
      await tx.checks.update({
        where: { id },
        data: {
          status: 'CLEARED', payment_date: effectiveDate, clearing_date: effectiveDate,
          updated_at: new Date(), updated_by: userId,
        },
      });
    });
    return this.findOne(id);
  }

  async settleOwnCheckFromCashBox(id: string, cashBoxId: string, date: string, userId: string) {
    const check = await this.findOne(id);
    if (!check.is_own || check.status !== 'CONFIRMED') {
      throw new BadRequestException('Solo se pueden pagar desde caja cheques propios confirmados');
    }
    if (!check.bank_account_id) {
      throw new BadRequestException('El cheque propio no tiene una cuenta bancaria asociada');
    }

    const effectiveDate = parseLocalDateTime(date);
    if (effectiveDate < new Date(check.due_date)) {
      throw new BadRequestException('La fecha efectiva no puede ser anterior al vencimiento del cheque');
    }
    if (effectiveDate > new Date()) {
      throw new BadRequestException('No se puede registrar el pago con una fecha futura');
    }

    const amount = Number(check.amount);
    await this.prisma.$transaction(async (tx) => {
      const existingCashMovement = await tx.cash_box_movements.findFirst({
        where: { reference_type: 'check_cash_payment', reference_id: check.id, deleted_at: null },
        select: { id: true },
      });
      const existingBankMovement = await tx.bank_account_movements.findFirst({
        where: { reference_type: 'check', reference_id: check.id, deleted_at: null },
        select: { id: true },
      });
      if (existingCashMovement || existingBankMovement) {
        throw new BadRequestException('El cheque ya tiene un pago registrado');
      }

      const cashBox = await tx.cash_boxes.findFirst({
        where: { id: cashBoxId, active: true, deleted_at: null },
        include: { current_session: true },
      });
      if (!cashBox) throw new NotFoundException('Caja no encontrada o inactiva');
      if (cashBox.status !== 'OPEN' || !cashBox.current_session_id || cashBox.current_session?.status !== 'OPEN') {
        throw new BadRequestException('La caja debe tener una sesión abierta');
      }
      if (cashBox.currency_code !== check.currency_code) {
        throw new BadRequestException('La moneda del cheque no coincide con la moneda de la caja');
      }

      const balance = await tx.cash_box_balances.findUnique({
        where: { cash_box_id_currency_code: { cash_box_id: cashBoxId, currency_code: check.currency_code } },
      });
      const balanceBefore = Number(balance?.balance ?? 0);
      if (balanceBefore < amount) {
        throw new BadRequestException(`Saldo insuficiente en caja. Disponible: ${balanceBefore.toFixed(2)}`);
      }
      const balanceAfter = Number((balanceBefore - amount).toFixed(2));

      const operation = await this.bankMovements.openOperation({
        bankAccountId: check.bank_account_id!,
        operationType: 'CASH_TRANSFER',
        sourceType: 'check_cash_settlement',
        sourceId: check.id,
        date: effectiveDate,
        currencyCode: check.currency_code,
        description: `Depósito desde caja y pago del cheque #${check.check_number}`,
        userId,
      }, tx);

      await tx.cash_box_movements.create({
        data: {
          cash_box_id: cashBoxId,
          session_id: cashBox.current_session_id,
          type: 'DEBIT',
          amount,
          currency_code: check.currency_code,
          balance_before: balanceBefore,
          balance_after: balanceAfter,
          description: `Efectivo depositado para pagar cheque propio #${check.check_number}`,
          reference_type: 'check_cash_payment',
          reference_id: check.id,
          bank_account_id: check.bank_account_id,
          payment_id: check.payment_id,
          date: effectiveDate,
          created_by: userId,
        },
      });
      await tx.cash_box_balances.update({
        where: { id: balance!.id },
        data: { balance: balanceAfter, updated_at: new Date(), updated_by: userId },
      });
      await tx.cash_box_sessions.update({
        where: { id: cashBox.current_session_id },
        data: { total_expenses: { increment: amount }, movement_count: { increment: 1 } },
      });

      await this.bankMovements.addMovement({
        bankAccountId: check.bank_account_id!,
        operationId: operation.id,
        type: 'DEPOSIT',
        nature: 'CREDIT',
        amount,
        currencyCode: check.currency_code,
        description: `Depósito de efectivo desde ${cashBox.name}`,
        referenceType: 'check_cash_funding',
        referenceId: check.id,
        date: effectiveDate,
        userId,
        recalculate: false,
      }, tx);
      await this.bankMovements.addMovement({
        bankAccountId: check.bank_account_id!,
        operationId: operation.id,
        type: 'CHECK_ISSUED',
        nature: 'DEBIT',
        amount: -amount,
        currencyCode: check.currency_code,
        description: `Débito cheque propio #${check.check_number}`,
        referenceType: 'check',
        referenceId: check.id,
        paymentId: check.payment_id,
        date: effectiveDate,
        userId,
        recalculate: false,
      }, tx);
      await this.bankMovements.closeOperation(operation.id, tx);
      await recalculateBankAccountLedger(tx, check.bank_account_id!);

      await tx.checks.update({
        where: { id: check.id },
        data: {
          status: 'CLEARED',
          payment_date: effectiveDate,
          clearing_date: effectiveDate,
          updated_at: new Date(),
          updated_by: userId,
        },
      });
    }, { isolationLevel: 'Serializable' });

    return this.findOne(id);
  }

  async reject(id: string, userId: string) {
    const check = await this.findOne(id);
    if (!check.is_own) {
      throw new BadRequestException('Solo se pueden rechazar cheques propios');
    }

    await this.prisma.checks.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        updated_at: new Date(),
        updated_by: userId,
      },
    });

    return this.findOne(id);
  }

  async findUpcoming(days: number = 7) {
    const today = this.argentinaDateStart();
    const futureDate = new Date(today);
    futureDate.setUTCDate(futureDate.getUTCDate() + days);

    return this.prisma.checks.findMany({
      where: {
        deleted_at: null,
        status: { in: ['PENDING', 'CONFIRMED'] },
        due_date: { gte: today, lte: futureDate },
      },
      orderBy: { due_date: 'asc' },
    });
  }

  async findPendingNotification() {
    const today = this.argentinaDateStart();

    return this.prisma.checks.findMany({
      where: {
        deleted_at: null,
        status: { in: ['PENDING', 'CONFIRMED'] },
        due_date: { lte: today },
      },
    });
  }

  async findNotificationAlerts(userId: string, upcomingDays = 30) {
    const today = this.argentinaDateStart();
    const upcomingLimit = new Date(today);
    upcomingLimit.setUTCDate(upcomingLimit.getUTCDate() + Math.max(1, Math.min(365, upcomingDays)));
    const existingCheckNotifications = await this.prisma.user_notifications.findMany({
      where: {
        recipient_user_id: userId,
        dismissed_until: null,
        type: { in: ['CHECK_DUE', 'CHECK_OVERDUE'] },
        target_id: { not: null },
      },
      select: { type: true, target_id: true },
      take: 500,
    });
    const upcomingNotifiedIds = existingCheckNotifications
      .filter(notification => notification.type === 'CHECK_DUE' && notification.target_id)
      .map(notification => notification.target_id as string);
    const overdueNotifiedIds = existingCheckNotifications
      .filter(notification => notification.type === 'CHECK_OVERDUE' && notification.target_id)
      .map(notification => notification.target_id as string);
    const thirdPartyWhere: Record<string, any> = {
      deleted_at: null,
      is_own: false,
      status: { in: ['PENDING', 'CONFIRMED'] },
      due_date: { lte: today },
      ...(overdueNotifiedIds.length ? { id: { notIn: overdueNotifiedIds } } : {}),
    };
    const ownWhere: Record<string, any> = {
      deleted_at: null,
      is_own: true,
      status: 'CONFIRMED' as const,
      due_date: { lte: today },
      ...(overdueNotifiedIds.length ? { id: { notIn: overdueNotifiedIds } } : {}),
    };
    const upcomingWhere: Record<string, any> = {
      deleted_at: null,
      status: { in: ['PENDING', 'CONFIRMED'] },
      due_date: { gt: today, lte: upcomingLimit },
      ...(upcomingNotifiedIds.length ? { id: { notIn: upcomingNotifiedIds } } : {}),
    };

    const preview = (where: Record<string, any>) => this.prisma.checks.findMany({
      where,
      select: { id: true, check_number: true, bank_name: true, due_date: true, is_own: true },
      orderBy: { due_date: 'asc' },
      take: 5,
    });

    const [thirdPartyCount, thirdPartyChecks, ownCount, ownChecks, upcomingCount, upcomingChecks] =
      await Promise.all([
        this.prisma.checks.count({ where: thirdPartyWhere }),
        preview(thirdPartyWhere),
        this.prisma.checks.count({ where: ownWhere }),
        preview(ownWhere),
        this.prisma.checks.count({ where: upcomingWhere }),
        preview(upcomingWhere),
      ]);

    return {
      third_party: { count: thirdPartyCount, checks: thirdPartyChecks },
      own: { count: ownCount, checks: ownChecks },
      upcoming: { count: upcomingCount, checks: upcomingChecks, days: upcomingDays },
    };
  }

  async markNotificationSent(id: string) {
    return this.prisma.checks.update({
      where: { id },
      data: { notification_sent: true },
    });
  }

  async remove(id: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const initial = await tx.checks.findFirst({
        where: { id, deleted_at: null },
        select: { payment_id: true, payment_allocations: { select: { payment_id: true } } },
      });
      if (!initial) throw new NotFoundException('Cheque no encontrado');
      const paymentIds = [...new Set([
        ...(initial.payment_id ? [initial.payment_id] : []),
        ...initial.payment_allocations.map((allocation) => allocation.payment_id),
      ])].sort();
      // El flujo de recuperación del pago bloquea primero el pago y luego el cheque.
      for (const paymentId of paymentIds) {
        await tx.$queryRaw`SELECT id FROM tenant.payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM tenant.checks WHERE id = ${id}::uuid FOR UPDATE`;
      const check = await tx.checks.findFirst({
        where: { id, deleted_at: null },
        select: { status: true, payment_id: true, payment_allocations: { select: { payment_id: true } } },
      });
      if (!check) throw new NotFoundException('Cheque no encontrado');
      const currentIds = [...new Set([
        ...(check.payment_id ? [check.payment_id] : []),
        ...check.payment_allocations.map((allocation) => allocation.payment_id),
      ])];
      if (currentIds.some((paymentId) => !paymentIds.includes(paymentId))) {
        throw new BadRequestException('El cheque cambió de pago. Volvé a intentar la eliminación.');
      }
      if (check.status === 'CLEARED') {
        throw new BadRequestException('No se puede eliminar un cheque ya cobrado');
      }
      const activePayment = currentIds.length ? await tx.payments.findFirst({
        where: { id: { in: currentIds }, deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] } },
        select: { id: true },
      }) : null;
      if (activePayment) {
        throw new BadRequestException('El cheque está asociado a un pago vigente. Anulá el pago antes de eliminarlo.');
      }
      await tx.payment_checks.deleteMany({ where: { check_id: id } });
      const now = new Date();
      return tx.checks.update({
        where: { id },
        data: { payment_id: null, deleted_at: now, deleted_by: userId, updated_at: now, updated_by: userId },
      });
    });
  }
}
