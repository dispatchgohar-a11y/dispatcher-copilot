# Mega Audit Fix — 2026-12-21 (Ali order: sab ek bar me fix)

YE REPORT ALI GOHAR KE LIYE HAI (copilot internal plan)

## Audit counts (simulation, live proof nahi)
- Broker: 206 unseen scenarios (AUDIT-BROKER-2026-12-21.md)
- Carrier: 147 unseen scenarios / 203 turns (AUDIT-CARRIER-2026-12-21.md)
- Problem: 30 unseen + 6 extra (AUDIT-PROBLEM-2026-12-21.md)
- Extra probes: broker/carrier/problem novel turns (/tmp probes, classes below)

## Classes fixed in this one combined fix
- PROBLEM mode lock: fee/storage/send-info kabhi problem report wipe nahi karta; BOOKED override problem par ignore.
- Broker P0: dead-area achhi rate par refusal band (empty exit miles rate nahi), cargo/insurance amount rate nahi, broker counter accept/halfway agreed sahi, fuel correction total hisab, rate-con mismatch flag + carrier name, payment terms purani offer accept nahi + TONU net-30/quick-pay se kharab nahi, covered polite keep-my-number.
- Broker sawal: guarantee, rate-con name, driver English, breakdown update, credit/days-pay, dedicated capacity, hello, greeting, double-brokering truth (Gohar Dispatch + carrier legal name flag), readback variants.
- Lane/miles/notes: Buffalo NY label, miles correction last-wins + four-twenty, deadhead correction, lumper correction not-wala amount ignore, no-lumper note, accessorial clause sentence boundary (TONU $150 net 30 se $30 nahi).
- Carrier P0: discount deal ($150 spoken bhi) refuse + BOOKED nahi, written guarantee refuse, minimum rate broker counter nahi (floor-leak guard carrier par nahi), fee+Pakistan dono jawab, card number refuse, trust+Pakistan 2-sentence jawab, email-only SEND_INFO (finalize scan bhi), callback day change replace, next-month, partner conditional, opt-out driver reversal, fleet running/parked + six trucks all flatbeds, try-free-first-load commit BOOKED, identity invent guard (Listening/Driving/Alarm Code/Eighty), repeat-prefix mangling band, cannot-guarantee grammar.
- Problem: theft/police accident nahi, traffic crash accident nahi, tow coming impounded nahi, receiver rejection/wet cargo, weather road closure, generic ETA/money/police-report/relief/repower/next-update notes, hotel/tow-pay/911-already/resolved jawab, safety/911 report line, Carrier Decision typo fix dono formatters.
- Outcome: achhi rate broker WALKED_AWAY nahi, fee-discussed carrier CALLBACK, problem no-turns NO_ANSWER.
- Regression: tests/mega-audit-2026-12-21.mjs (audit classes lock).

## Honest remaining limits (live test se pata chalega)
- Kuch exotic lane traps (through-city, two-load switch equipment/initial, split seven/fifty initial), kuch problem SAY repeat variants, time-log delay server processing hai (Deepgram EOT wait shamil nahi), real TINE/headset audio abhi live unverified.
- Simulation pass = ready nahi. Fresh unseen broker/problem/carrier Ali ke laptop par UPDATE.bat + Ctrl+Shift+R ke baad pass = proof.

## Build
- Build ID: 2026-12-21-mega-audit (server + PWA same)
