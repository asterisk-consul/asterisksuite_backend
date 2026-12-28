-- Solo lectura. Ejecutar en la base de la empresa a revisar.
-- Una fila por crédito de reemplazo activo sin orden ni operación comercial.
-- El impacto se expresa en la moneda base de la cuenta.
SELECT current_database() AS empresa,
       p.name AS cliente, t.code AS tipo, f.number AS factura, f.date AS fecha,
       f.currency_code AS moneda, f.total, e.amount AS credito_reemplazo,
       e.balance_before - e.balance_after AS impacto_en_moneda_base,
       a.balance AS saldo_actual,
       a.balance + sum(e.balance_before - e.balance_after)
         OVER (PARTITION BY a.id) AS saldo_estimado_sin_esos_creditos,
       a.id AS cuenta_id, f.id AS factura_id, e.id AS movimiento_id
FROM tenant.current_account_entries e
JOIN tenant.current_accounts a ON a.id = e.current_account_id AND a.deleted_at IS NULL
JOIN tenant.documents f ON f.id = e.reference_id AND f.party_id = a.party_id
JOIN tenant.document_types t ON t.id = f.document_type_id
JOIN tenant.business_parties p ON p.id = f.party_id
WHERE e.reference_type = 'order_invoice_replacement' AND e.deleted_at IS NULL
  AND t.category = 'INVOICE' AND t.direction = 1
  AND f.status = 2 AND f.deleted_at IS NULL
  AND f.parent_document_id IS NULL AND f.commercial_operation_id IS NULL
ORDER BY p.name, f.date, f.number, e.id;
