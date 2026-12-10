const ASSIGNMENT_BATCH_SIZE = 200;

function dateOnly(value: string | Date) {
  if (value instanceof Date) return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  return new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
}

/**
 * Sincroniza la participación de un socio en OVs desde su fecha de vigencia.
 * Recorre y escribe en lotes acotados; las OVs que ya tienen una liquidación
 * no cancelada conservan su asignación histórica.
 */
export async function syncPartnerShareAssignments(
  prisma: any,
  input: {
    partnerId: string;
    sharePercentage: string | number | null;
    effectiveFrom: string | Date;
    previousEffectiveFrom?: string | Date | null;
    userId?: string;
  },
) {
  const effectiveFrom = dateOnly(input.effectiveFrom);
  if (Number.isNaN(effectiveFrom.getTime())) throw new Error('La fecha de vigencia de la participación no es válida.');

  const percentage = input.sharePercentage == null || input.sharePercentage === ''
    ? 0
    : Number(input.sharePercentage);
  if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
    throw new Error('El porcentaje de participación debe estar entre 0% y 100%.');
  }

  const settings = await prisma.sales_flow_settings.findUnique({
    where: { settings_key: 'default' },
    select: { partner_share_basis: true },
  });
  const calculationBasis = settings?.partner_share_basis ?? 'ORDER';
  const previousEffectiveFrom = input.previousEffectiveFrom ? dateOnly(input.previousEffectiveFrom) : null;
  let cursor: string | undefined;
  let processed = 0;

  // Si la fecha de inicio se mueve hacia adelante, quitamos solo las
  // asignaciones pendientes del intervalo que deja de estar cubierto.
  if (previousEffectiveFrom && previousEffectiveFrom < effectiveFrom) {
    let previousCursor: string | undefined;
    while (true) {
      const documents = await prisma.documents.findMany({
        where: {
          deleted_at: null,
          date: { gte: previousEffectiveFrom, lt: effectiveFrom },
          status: { gt: 0, not: 8 },
          document_types: { category: 'ORDER', direction: 1 },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: ASSIGNMENT_BATCH_SIZE,
        ...(previousCursor ? { cursor: { id: previousCursor }, skip: 1 } : {}),
      });
      if (!documents.length) break;

      const documentIds = documents.map((document: { id: string }) => document.id);
      await prisma.$transaction(async (tx: any) => {
        const settledDetails = await tx.hr_vale_partner_share_details.findMany({
          where: {
            partner_id: input.partnerId,
            document_id: { in: documentIds },
            hr_vale: { deleted_at: null, status: { not: 'CANCELLED' } },
          },
          select: { document_id: true },
        });
        const settledDocumentIds = new Set(settledDetails.map((detail: { document_id: string }) => detail.document_id));
        const pendingDocumentIds = documentIds.filter((id: string) => !settledDocumentIds.has(id));
        if (pendingDocumentIds.length) {
          await tx.sales_partner_share_assignments.updateMany({
            where: { partner_id: input.partnerId, document_id: { in: pendingDocumentIds }, active: true },
            data: { active: false, updated_at: new Date(), updated_by: input.userId },
          });
        }
      });
      previousCursor = documents[documents.length - 1].id;
    }
  }

  while (true) {
    const documents = await prisma.documents.findMany({
      where: {
        deleted_at: null,
        date: { gte: effectiveFrom },
        status: { gt: 0, not: 8 },
        document_types: { category: 'ORDER', direction: 1 },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: ASSIGNMENT_BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (!documents.length) break;

    const documentIds = documents.map((document: { id: string }) => document.id);
    await prisma.$transaction(async (tx: any) => {
      const settledDetails = await tx.hr_vale_partner_share_details.findMany({
        where: {
          partner_id: input.partnerId,
          document_id: { in: documentIds },
          hr_vale: { deleted_at: null, status: { not: 'CANCELLED' } },
        },
        select: { document_id: true },
      });
      const settledDocumentIds = new Set(settledDetails.map((detail: { document_id: string }) => detail.document_id));
      const pendingDocumentIds = documentIds.filter((id: string) => !settledDocumentIds.has(id));

      if (pendingDocumentIds.length && percentage > 0) {
        await tx.sales_partner_share_assignments.createMany({
          data: pendingDocumentIds.map((documentId: string) => ({
            document_id: documentId,
            partner_id: input.partnerId,
            share_percentage: percentage,
            calculation_basis: calculationBasis,
            active: true,
            created_by: input.userId,
          })),
          skipDuplicates: true,
        });
        await tx.sales_partner_share_assignments.updateMany({
          where: { partner_id: input.partnerId, document_id: { in: pendingDocumentIds } },
          data: {
            share_percentage: percentage,
            calculation_basis: calculationBasis,
            active: true,
            updated_at: new Date(),
            updated_by: input.userId,
          },
        });
      } else if (pendingDocumentIds.length) {
        await tx.sales_partner_share_assignments.updateMany({
          where: { partner_id: input.partnerId, document_id: { in: pendingDocumentIds }, active: true },
          data: { active: false, updated_at: new Date(), updated_by: input.userId },
        });
      }
    });

    processed += documents.length;
    cursor = documents[documents.length - 1].id;
  }

  return processed;
}
