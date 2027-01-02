import type { BillingSettings } from "./types"

type SaveCheckedSettings = Pick<
  BillingSettings,
  | "receiptFooter"
  | "barcodeLabel"
  | "catalogCustomFields"
  | "catalogCustomOptions"
  | "catalogOptions"
>

const sameList = (expected: string[], actual?: string[]) =>
  Array.isArray(actual) &&
  expected.length === actual.length &&
  expected.every((value, index) => value === actual[index])

export const billingSettingsWereSaved = (
  submitted: SaveCheckedSettings & Partial<Pick<BillingSettings, "stockMovementRules">>,
  saved: Partial<SaveCheckedSettings & Pick<BillingSettings, "stockMovementRules">>,
) => {
  const fields = submitted.catalogCustomFields
  const label = saved.barcodeLabel
  const groups = Object.keys(submitted.catalogOptions) as (keyof BillingSettings["catalogOptions"])[]
  return (
    saved.receiptFooter === submitted.receiptFooter.trim() &&
    (!submitted.stockMovementRules || (
      submitted.stockMovementRules.fastDays === saved.stockMovementRules?.fastDays &&
      submitted.stockMovementRules.fastMinimumPercent === saved.stockMovementRules?.fastMinimumPercent &&
      submitted.stockMovementRules.slowDays === saved.stockMovementRules?.slowDays &&
      submitted.stockMovementRules.slowMinimumPercent === saved.stockMovementRules?.slowMinimumPercent &&
      submitted.stockMovementRules.slowMaximumPercent === saved.stockMovementRules?.slowMaximumPercent &&
      submitted.stockMovementRules.deadDays === saved.stockMovementRules?.deadDays
    )) &&
    label != null &&
    (Object.keys(submitted.barcodeLabel) as (keyof typeof label)[]).every(
      (key) => submitted.barcodeLabel[key] === label[key],
    ) &&
    sameList(fields, saved.catalogCustomFields) &&
    fields.every((field) =>
      sameList(
        submitted.catalogCustomOptions[field] ?? [],
        saved.catalogCustomOptions?.[field] ?? [],
      ),
    ) &&
    groups.every(
      (group) => sameList(submitted.catalogOptions[group], saved.catalogOptions?.[group]),
    )
  )
}
