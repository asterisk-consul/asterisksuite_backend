import { BadRequestException } from '@nestjs/common';

const vatConditionAliases: Record<string, string> = {
  RI: 'RESPONSABLE_INSCRIPTO',
  MONO: 'MONOTRIBUTO',
  CF: 'CONSUMIDOR_FINAL',
  EX: 'EXENTO',
};

const validVatConditions = new Set(Object.values(vatConditionAliases));

export function normalizePartyVatCondition(value?: string | null): string | null | undefined {
  if (value === undefined) return undefined;
  const normalized = value?.trim().toUpperCase().replace(/\s+/g, '_');
  return normalized ? vatConditionAliases[normalized] ?? normalized : null;
}

export function requireCommercialVatCondition(value?: string | null): void {
  if (!value || !validVatConditions.has(value)) {
    throw new BadRequestException(
      'La condición frente al IVA es obligatoria para clientes y proveedores. Elegí la condición fiscal real; no se asigna Consumidor Final automáticamente.',
    );
  }
}
