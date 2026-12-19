# Copilot issues collect — 2026-12-19 (Ali order: pehle saare masle, phir ek combined fix)

## Test 24 carrier (Marcus Webb / Webb Line Transport, Amarillo)
Outcome CALLBACK correct, fee/next step correct.
1. Carrier/Owner blank — "Marcus Webb here. Webb line transport out of Amarillo" intro pattern miss (name-here sentence + company next sentence, lowercase suffix).
2. Trucks 5 wrong — spoken 3 trucks (2 flatbeds + 1 dry van, dry van down till Monday, 2 rolling). "We have got three trucks" fleet regex miss; equipment restatement added counts (2+2 flatbed).
3. Equipment FLATBED only; Preferences invented "4x flatbed + 1x dry van".
4. Preferences missing: home most weekends; no New York / no California (STT "know New York, know California"); minimum $3/mi ("at least three dollars a mile all in"). Deadhead limit captured.

## Status note
Stop order received after local working-tree edits + tests for above were already made in ~/workspace/dispatcher-copilot/ (456 adversarial checks, run-tests 25/25, build OK). ZIP was NOT rebuilt after stop order. Do not ship piecemeal; collect further complex-test issues, then one combined fix + ZIP.

## Test 27 carrier (Rosa Delgado, El Paso) — fixed locally, ZIP not rebuilt
Equipment header REEFER only (PWA ignored equipment_label), min rate
"three twenty five a mile" mis-parsed, no-go generic, goodbye closing
answered with email/discovery line. Fixes: PWA PostCall/History header
uses equipment_label (full counts), report-generator derives label from
equipment_list, spoken min-rate variants ($3.25/$3.10/$2.90/point/cents),
specific no-go places, home-every-<day>, deadhead value, no-touch
variants, equipment-in-shop pref, explicit-fleet vs equipment-sum trucks,
send-info-by-email + goodbye closing (CALLBACK/SEND INFO + warm goodbye).
Verified replay/adversarial + run-tests + build; simulation only, not
live proof. ZIP NOT rebuilt per order.
