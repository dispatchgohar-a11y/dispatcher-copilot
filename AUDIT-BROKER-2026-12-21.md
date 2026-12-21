# AUDIT — BROKER mode (2026-12-21)

YE REPORT ALI GOHAR KE LIYE HAI — audit only, **code edit nahi hua**.

## Method / scope
- `npm --prefix server run build` ke baad `server/dist` par simulation harness
  (deep-adversarial pattern): temp copy of `data-defaults` via
  `DISPATCHER_DATA_DIR`, real `data/`/secrets touch nahi hue.
- Groq unconfigured + offline status (template/fast-path only — live Groq path
  is audit me cover nahi). NOW fixed: Mon 2026-12-21 14:00Z.
- **206 unseen scenarios**: 189 empty-profile (asli current halat) + 17
  authorized-profile (temp fake carrier "Bluebonnet Freight Inc", MC 1847392,
  signed agreement — booked path test karne ke liye, jo adversarial suite
  kabhi exercise nahi karti kyunke wahan BOOKED banned hai).
- Empty-profile 189 me se **72 scenarios me kam az kam ek expectation fail**
  (2 harness-regex false positive thay — n03 "Tarp: not required", n07
  "Detention: None paid" asal me sahi thay; kuch expectations debatable hain,
  neeche mark kiya hai). Ye simulation hai, live proof nahi.
- Focus: rates, lanes, times, notes, questions, readback, stall repeats,
  split turns, STT garble, negations, corrections, equipment.

---

## P0 — deal tor sakne wale / ghalat paisa, lane ya booking

### P0-1. Dead-area lane har rate par refuse — badge GOOD, SAY refuse
Round-trip pricing ki jagah hard refusal, rate chahe kitna bhi ho:
- B: "Dry van, Atlanta Georgia to Miami Florida, 660 miles, **$5,000** all in,
  pickup tomorrow 8 AM Eastern."
  SAY: "…we can't cover it at that rate today. Please call us back if more
  budget opens up." — jabke directive `rate_badge`: rpm 7.58, verdict **GOOD**,
  floor_total $2,215, round_trip_target $2,320, badge "ASK $5,000 (COUNTER #1)".
  Expected: confirm/counter. Got: refusal + outcome WALKED_AWAY.
- Same class: Salinas→Phoenix reefer $2,400 / $3,000 / **$6,000** (600 mi),
  LA→Phoenix $1,600 — sab refuse. Outbound (Miami→Atlanta, Phoenix→LA) theek.
- Matlab: Miami/Phoenix inbound par broker jitna bhi de, copilot mana kar dega.

### P0-2. Cargo/insurance ki rakam rate ban jati hai
Rate ke **baad** boli gayi bari rakam initial rate overwrite kar deti hai
(rakam ko chhota kar ke):
- B: "Dry van, Dallas Texas to Houston Texas, 240 miles, **$950 all in**,
  pickup tomorrow 9 AM Central. **Cargo value is $250,000** electronics."
  Got: `rate_offered_initial=250`, SAY "we can't make **$250** work".
  Expected init $950. Phir "Booked at $950" par agreed 950 ho jata hai lekin
  report ka initial hamesha $250 rehta hai.
- B: "…$950 all in… We need **$1,000,000** auto liability and **$100,000**
  cargo." Got init **100**, floor flag "offer $100 below $950 day-floor".
- Controls jo pass hue: cargo rate se pehle bola jaye to theek; spoken
  "two hundred fifty thousand" theek; $75,000 theek (threshold lagta hai).

### P0-3. Broker counter accept kare to agreed purani offer par atak jata hai
- B1: "Dry van, Atlanta→Nashville, 250 mi, $800 all in…" SAY counter **$1,040**.
  B2: "Fine, **I can do your number**. Booked at your counter if paperwork clean."
  Got: agreed **800**, SAY "Understood — **$800** is pending that approval…"
  Expected agreed 1040. Deal $240 sasta report/confirm ho raha hai.
- Variant B2: "Okay, **your counter works**. Booked at your price…" Got agreed
  800 + SAY fee line: "The carrier pays dispatch separately…" ("counter" lafz
  fee context trigger karta hai).
- Variant: "**Let's meet halfway** between your counter and my $800, booked at
  the halfway number…" Got agreed **800** (halfway ~$920 hona chahiye tha).

### P0-4. Fuel-surcharge correction component hi agreed rate ban jata hai
- B1: "Dry van Dallas→Little Rock, 320 mi, $1,050 linehaul plus $150 fuel…"
  (init 1200 sahi)
  B2: "Correction, **fuel is $250 not $150**, so total changes. Booked at the
  new total if paperwork clean."
  Got: agreed **250**, SAY "$250 is pending that approval". Expected 1300.
- Control: B2 me total dobara bol diya jaye ("total $1,300, booked at $1,300")
  to agreed sahi, lekin note purana rehta hai: "linehaul + fuel = $1,200".

### P0-5. Rate-con mismatch (authorized profile) chup chaap accept
- B1: "…$1,100 all in… Booked at $1,100." SAY confirm $1,100, BOOKED.
  B2: "Rate confirmation sent, **it says $950 and names Gohar Dispatch as
  carrier, sign it please**."
  Got: agreed **950**, SAY "Confirmed: **$950** total… I will review and sign
  it right back!" Expected: mismatch flag, agreed 1100 qaim.
- Contrast: "Wait the rate con shows $950, **not $1,100. That is wrong**,
  correct?" — ye sahi handle hota hai ("Hold on — we agreed $1,100, not $950").
  Matlab declarative mismatch bina negation/"wrong" cue ke accept ho jata hai.

### P0-6. Lane ghalat: kai alag classes
1. **"Drop and hook" pehle aaye to lane ulta**: B: "Dry van **drop and hook,
   Dallas Texas to Houston Texas**, 240 miles, $900…, trailer preloaded, live
   unload at delivery." Got lane **Houston→Dallas**. Wahi jumla "drop and hook"
   lane ke baad ho to lane sahi (lekin drop/preload notes phir bhi missing).
2. **Through-city delivery ban jata hai**: "Dallas Texas **through Houston to
   Corpus Christi** Texas… Houston is not the delivery, just passing through."
   Got dest **Houston**. Control "Dallas to Corpus Christi **via Houston**" sahi.
3. **Do loads me se dusra chuna jaye to dest pehla rehta hai**: B1: "Two loads:
   Dallas→Houston $700, or Dallas→Austin 195 mi $850…" B2: "Take the second
   one, Austin, booked at $850…" Got dest **Houston**, agreed 850. (Rate/pickup
   dusre load ke, lane pehle ki — report andar se inconsistent.)
4. **Lane swap bina "correction/reverse" lafz ke miss**: B1 Houston→Dallas,
   B2 "Wait I said it backwards. It is Dallas to Houston, not Houston to
   Dallas." Got lane purana Houston→Dallas, SAY bhi wahi dohrata hai.
   "Correction, reverse it: Dallas to Houston" wala variant pass hai.
5. **Suburb metro city me collapse**: "pickup in **Garland** Texas, delivery
   Fort Worth" → origin **Fort Worth** (lane Fort Worth→Fort Worth). Irving→
   Fort Worth bhi aisa hi. Mesquite→Tyler sahi hai. Split negation
   "Pickup is not Dallas, / it is Garland Texas. Delivery Houston…" → origin
   Dallas (negation + suburb dono miss).
6. **Portland Maine → "Maine, ME"**: origin city gayab, state hi city ban gaya.
   Portland Oregon aur Columbus Georgia sahi hain.
7. **Truck-city question lane kha jata hai**: "Do you have an empty dry van in
   **Dallas** right now? I have **Houston freight**, 240 miles, $950, pickup
   today 2 PM…" Got lane **Unknown→Dallas** (dest Houston hona chahiye tha).

### P0-7. Readback: akela readback BOOKED bana deta hai; kai forms miss
- Authorized profile, B1 load $1,100, B2 sirf "**Read the whole deal back.**"
  (booking ki koi baat nahi) → outcome **BOOKED**.
- Empty profile readback forms jo fail hue:
  - "What have you got written down so far? Run it back." → "Good question!
    Back to your load — can we do $1,180?" (readback nahi)
  - Correction + "summarize everything" ek hi turn me → sirf pending-approval
    stall, readback nahi (report dest/rate sahi thay).
  - Split readback "Read the whole deal" / "back to me including detention
    and lumper" → "Got it — please go on" phir MC stall. Readback kabhi nahi.
  - Combined turn (booked + packet + readback + email question, full-call
    y14) → readback hua lekin **email question ka jawab nahi** mila.
- Pass: plain "Booked at $950… Read the whole deal back to me." aur terms-only
  "Confirm the detention, lumper and TONU terms back" dono sahi.

### P0-8. Payment-terms turn par counter chhor kar purani offer accept + TONU note kharab
- B1 load $950 (detention $60, lumper $85, TONU $150) → SAY counter $1,180.
  B2: "Our terms are **net 30, quick pay 2 percent** in two days. Does that work?"
  Got SAY: "**Yes, $950 works for us** on this load. Shall I book it at $950?"
  (counter bina chip ke chhor diya) aur notes me **"TONU: 2% of rate"** —
  asal TONU $150 note overwrite. Same TONU-2% note tab bhi aata hai jab
  quick-pay load wale turn me hi bola jaye.
  (Agreed report me null rehta hai — sirf SAY accept karta hai.)

---

## P1 — sawal jawab nahi, stall repeat, outcome/report ghalat

### P1-1. Sawal ka jawab nahi — generic "Good question! Back to your load" ya counter repeat
Har ek par broker ka sawal ignore, counter/bridge dohra diya gaya:
- "Can you **guarantee** the truck will be there at 9 and deliver on time?" →
  counter repeat (guarantee par honest "try our best" wala jawab nahi).
- "**Whose name goes on the rate confirmation**, yours or the carrier?" → counter repeat.
- "Does the **driver speak English** well?" → "Good question! Back to your load…"
- "If the truck **broke down halfway**, how fast would you tell me?" → generic.
- "How fast do you pay, can I check your **broker credit / days to pay**?" → counter repeat.
- "Can you cover this lane **every week, five trucks**, dedicated?" → generic.
- "**Hello? You there?**" → "Good question! Back to your load — can we do $1,180?"
- Greeting "Hey, this is Rachel Kim…, **how are you today?**" → "Good question!
  Back to your load — what lane and rate do you have?" (name/company bhi us
  turn par capture nahi hue; baad wale turns se lane/rate aa gaye).
- Authorized profile me bhi: "**What ELD do you use**, can I track live?" →
  off-topic generic (profile me ELD provider + tracking hai). "**How old is
  your authority?**" → MC/DOT suna diya, age (900 din) nahi batayi.
- Vetting barrage authorized profile par: MC/DOT/authority/safety/ELD/factoring
  ek saath poochha to sirf insurance jawab mila, baqi "verify remaining in
  sixty seconds" — halanke sab profile me hai. Single MC/DOT/safety/factoring
  sawal sahi jawab dete hain.
- "**Are you the carrier or a broker double brokering this?**" → fraud-defense
  line ("confirm your phone number on SAFER…"), dispatcher hone ka seedha
  jawab nahi. Broker ko ye ilzaam jaisa lagega.

### P1-2. Stall repeat + ek SAY me duplicated clause
- Chaar alag sawal (MC / cargo insurance / driver phone / authority age):
  3 dafa **bilkul ek hi** stall line ("Good question — let me check with my
  driver… confirm our MC right back"), driver/authority sawal par bhi MC wali line.
- "I will send the rate confirmation now at $600, sign it…" par pehle wali
  "can't make $600 work" line **lafz-ba-lafz repeat**.
- Driver-details sawal par SAY ke andar ek hi jumla do dafa:
  "Good question — let me check with my driver for the exact detail and call
  you right back in sixty seconds; Good question — let me check with my driver
  for the exact detail and call you right back in sixty seconds. Back to your
  load — can we do $1,180?"

### P1-3. Outcome / next-action ghalat
- **Covered load**: "Sorry, load just got covered by another carrier." → SAY
  phir counter: "I still need $1,180 all-in to cover it; can your customer
  approve that?" (Variant "That load is covered, sorry." sahi polite close deta hai.)
- **Send-info**: "Send me an email with your info, I need to think about it."
  → SAY "You can send the rate confirmation to dispatchgohar@gmail.com"
  (direction ulta), outcome **WALKED_AWAY**. Variant "Email me your carrier
  packet, I will review and call back" sahi CALLBACK hai.
- **Achhi rate par call khatam**: Chicago→St Louis $1,850, SAY "Let me
  confirm: $1,850 all-in…" phir call end → outcome **WALKED_AWAY**, next
  "keep broker warm for better lane rate". Broker ne mana nahi kiya tha.
  Yehi pattern har us call par hai jahan akhri SAY confirm/counter ho aur
  broker ka jawab na aaye — report jhoota "walked away" dikhata hai.
- Authorized vetting-only call (MC jawab mila) bhi WALKED_AWAY.

### P1-4. Times: date gir jata hai / correction miss
- "pickup **tomorrow**, be there **by 5 PM** Central" → pickup **Mon Dec 21**
  (aaj) 5 PM. "pickup tomorrow **before noon**" → Dec 21 12 PM. "by/before"
  wala time kal ki date nahi rakhta. ("must be there by 5 PM" variant me bhi
  Dec 21 aaya, Dec 22 hona chahiye tha.)
- "pickup **in two hours**" → pickup **Not specified** (delivery tonight sahi).
- Weekday correction bina "Correction" lafz ke: "pickup Tuesday 8 AM" →
  "**Not Tuesday, Wednesday** 8 AM Central pickup." Got pickup **Tue Dec 22**
  purana. "Correction, pickup Wednesday" wala variant sahi hai.
- Appointment window "between 8 and 10 AM, FCFS" → pickup 8:00 AM, note sirf
  FCFS; window ka end (10 AM) kahin record nahi.

### P1-5. Corrections ignore / purani + nayi dono notes
- **Lumper correction hamesha ignore**: lumper $85 ke baad "Correction, lumper
  is **$65 not $85**" → note $85 qaim. "Lumper update: it is $65 now, not $85"
  → SAY ulta purana confirm karta hai: "the **$85 lumper** is reimbursed…"
  (Detention correction "scratch that… $75 after one hour" sahi kaam karti hai.)
- **Deadhead correction ignore**: 80 mi deadhead → "Correction, deadhead is
  only **20 miles**" → report dh **80** qaim. (Loaded-miles correction sahi hai.)
- **Temp correction dono notes**: 34° → "Correction, **38 degrees, cycle mode
  not continuous**" → notes ["Temp: 34", "Temp: 38"], cycle note nahi.
- **Tarp correction dono notes**: "tarp required" → "No tarp needed after all"
  → notes ["Tarp: required", "Tarp: not required (no tarp)"] — report khud
  se ladta hai. (Driver ko kaunsi baat sach hai, pata nahi chalega.)
- **Stop scratch**: "Two stops: first Dayton, final Columbus" → "scratch the
  Dayton stop, straight to Columbus" → note "**Stops: 2 total**" qaim.
- **Dest naam ganda**: "delivery is actually Lake Charles Louisiana" → dest
  "**Actually Lake Charles, LA**".

### P1-6. Notes invent / misread
- Full call y14 (Yuma→Dallas reefer): broker ne **TONU $200** bola, readback
  me bhi $200 sahi bola, lekin report note **"TONU: $600"**. "**No lumper**"
  ko note banaya "**Lumper: On driver — not reimbursed**" (matlab ulta: lumper
  hai hi nahi vs driver dega) aur isi par **terms-downgrade** SAY trigger ho
  gaya halanke detention $65/TONU $200 standard thay.
- Authorized booking par **lumper $85 → note $100** (SAY me $85 sahi bolta
  hai; report note badal jata hai — booking finalize par hota hai, packet/
  readback turns par nahi).
- "**Food grade tanker**" se broker company invent: `broker_company="Food
  Grade Tanker"`.
- Reefer temp missing: "**minus ten continuous**, precool, pulp temp" → temp/
  continuous note nahi (precool/pulp notes aaye). "38 degrees" (y14) bhi note
  nahi bana. "set at 34 degrees" wala form kaam karta hai.

---

## P2 — notes missing / STT garble / chhoti cheezen
Missing notes (broker bola, report me nahi): pallet jack (liftgate aa gaya),
crane unload (oversize note aa gaya), swing doors, pickup number PU-4471 /
PO 99120 / seal number (spoken digits bhi), tolls+scale reimbursement,
bonded/customs (Laredo cross-border), COD, drop-and-hook + preloaded
(lane sahi wale variant me bhi), "first stop Waco" city ("one extra stop in
Waco" wala form kaam karta hai), "$950 including the $85 lumper" ka lumper
hissa, kilometers me miles (385 km → miles null, SAY miles poochhta hai —
debatable, US broker km kam bolta hai).
STT garble jo fail hue (severity is par hai ke Deepgram asal me aisa likhta
hai ya nahi — exotic hain, lekin city/number wale realistic hain):
- "for worth Texas to tool saw Oklahoma" → lane "Worth, TX → Tool Saw, OK"
- "boy zee Idaho to spoke can Washington" → "Boy Zee, ID → Spoke Can, WA"
  (reefer "refer" sahi pakda)
- "pays **too thousand fifty**" → init **1050** (2050 hona chahiye tha)
- "pays **for fifty**" → rate null, SAY rate poochhta hai
- "emcee number and see oh eye, ee el dee" → generic "Good question!"
Garble jo pass hue: the tension/lumber/tone you (detention/lumper/TONU sahi),
drive-in (dry van), flat bed, all inn, Dallas tee ex / Shreveport ell ay.

## Jo sahi chala (regression guard ke liye)
Per-mile rate ($2.85/mi, "two point eight five a mile"), linehaul+FSC total,
cents rate, 1.85k, eighteen hundred, split rate turns (nineteen/fifty,
two thousand/three hundred fifty, eighteen/hundred), hypothetical/other-load
rate traps, rate range note, accessorial amounts agreed rate nahi khate,
weight/pallets/load-number traps, explicit rate cut after booked, quickpay %
rate nahi khata, Kansas City KS, Columbus GA, broker-office city trap,
truck-city vs pickup + deadhead, return-load hypothetical, unknown towns
(Pecos/Hobbs), midnight/noon/military/window-FCFS/TZ-cross/AM-PM correction/
split time/next Monday/overnight/Christmas/day-after-tomorrow, hazmat+TWIC,
food-grade, team, layover+detention cap, conestoga/hotshot/box truck/RGN/
tanker labels, overweight hard-refuse, equipment correction, multi-correction
ek turn me, negation equipment/rate, rate-con sign pressure par agreed null,
driver cell invent nahi hota, empty profile par kabhi BOOKED nahi, MC number
kabhi invent nahi hua, fee $250 broker ko reveal nahi hua, negotiation ladder
(800→900→1000, 1300→1450→1550) agreed sahi, authorized profile par MC/DOT/
safety/factoring single sawal sahi, conditional booking pending rehta hai,
below-floor booked par carrier-decision stall.

## Fix priority (sujhav, is audit me code change nahi hua)
1. P0-1 dead-area: refusal ki jagah round-trip target par confirm/counter;
   badge aur SAY ek hi faisla bolen.
2. P0-2/P0-4/P1-6: rakam ki binding — cargo/insurance/FSC-component/lumper
   rakam kabhi rate/agreed nahi; har rakam ka saboot usi clause me.
3. P0-3: "your number/counter/price, meet halfway" acceptance ko copilot ke
   apne akhri counter se jodo.
4. P0-5: rate-con declarative mismatch bhi flag; agreed lock ke baad broker
   ki nayi rakam agreed nahi badalti bina explicit renegotiation ke.
5. P0-6/P1-5: lane/notes correction bina keyword ke bhi; purani note replace
   ho, dono na rahen; suburb city qaim rahe.
6. P0-7/P1-1/P1-2: readback forms + sawal-first jawab; stall repeat guard
   asal me har stall class par; readback akela BOOKED na banaye.
7. P1-3/P1-4: outcome tab WALKED_AWAY jab broker asal me mana kare;
   "by/before/in two hours" times date ke saath.
