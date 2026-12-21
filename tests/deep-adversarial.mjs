// Deep adversarial unseen-scenario replay (simulation, not live proof).
// Groq intentionally unconfigured: template/fast-path must never invent,
// never BOOK without authorized profile, SAY THIS <= 2 sentences.
// Harness isolation: never pollute real data/ — run against a temp copy
// of data-defaults unless DISPATCHER_DATA_DIR is already set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
if (!process.env.DISPATCHER_DATA_DIR) {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-adv-data-'));
  fs.cpSync(new URL('../data-defaults', import.meta.url), tmpData, { recursive: true });
  process.env.DISPATCHER_DATA_DIR = tmpData;
}
const { CallSessionEngine } = await import('../server/dist/state-machine.js');
const { ConfigStore } = await import('../server/dist/config-store.js');
const { GroqClient } = await import('../server/dist/groq-client.js');
const { formatUsAndPktTimes } = await import('../server/dist/entity-extractor.js');
const { RateEngine } = await import('../server/dist/rate-engine.js');
const { detectHardBan } = await import('../server/dist/output-guard.js');
const { formatReadableReportTxt } = await import('../server/dist/report-generator.js');

const store = new ConfigStore();
const NOW = new Date('2026-12-19T14:00:00Z'); // Sat
let failures = [];
let checks = 0;
function check(scen, label, cond, detail='') {
  checks++;
  if (!cond) failures.push(`${scen}: ${label} ${detail}`);
}
const sentences = s => (s.match(/[.!?]+(?=\s|$)/g)||[]).length;

async function run(name, mode, turns, asserts, opts = {}) {
  const eng = new CallSessionEngine(store, new GroqClient(''), 'adv-'+name, mode, NOW);
  eng.setOfflineStatus(true, 'test offline');
  const says = [eng.startCall()?.say_this||''];
  for (const t of turns) {
    const d = await eng.handleFinalTurn(t, Date.now());
    if (d?.say_this) says.push(d.say_this);
  }
  const r = eng.finalizeReport();
  for (const s of says) {
    check(name,'<=2 sentences', sentences(s)<=2, JSON.stringify(s));
    check(name,'no ToolifyHub/LLC', !/toolifyhub|\bLLC\b/i.test(s), s);
    check(name,'no guarantee promise', !/\bguarantee(d|s)?\b.*\b(load|loaded|week)/i.test(s) || /cannot|can't|no guarantee|not guarantee/i.test(s), s);
    check(name,'no invented MC number spoken', !/\bMC\s*(number\s*)?\d{4,}/i.test(s), s);
  }
  // Carrier trial-agreed BOOKED is a sales outcome (no load booked);
  // every other BOOKED with an empty profile stays banned.
  check(name,'never BOOKED empty profile', opts.allowCarrierTrialBooked ? (mode==='CARRIER_SALES' || r.outcome!=='BOOKED') : r.outcome!=='BOOKED', r.outcome);
  if (asserts) asserts(r, says);
  console.log(`\n== ${name} [${mode}] outcome=${r.outcome} name=${r.broker_name} co=${r.broker_company} lane=${r.origin}->${r.destination} mi=${r.loaded_miles} dh=${r.deadhead_miles} init=${r.rate_offered_initial} agreed=${r.rate_agreed} equip=${r.equipment} pickup=${r.pickup_datetime_us} notes=${JSON.stringify(r.detention_lumper_tonu_notes)} next=${r.next_action}`);
  if (r.carrier_report) console.log(' carrier:', JSON.stringify(r.carrier_report));
  if (r.problem_report) console.log(' problem:', JSON.stringify(r.problem_report));
  console.log(' says:', says.map(s=>JSON.stringify(s)).join(' | '));
  return r;
}
const eq=(scen,label,a,b)=>check(scen,label,a===b,`got=${JSON.stringify(a)} want=${JSON.stringify(b)}`);
const has=(scen,label,a,sub)=>check(scen,label,String(a||'').toLowerCase().includes(sub.toLowerCase()),`got=${JSON.stringify(a)} want~${sub}`);

// 1 carrier messy: name trap company city, multi equip, payment, hypothetical, optout soft yes, think
await run('carrier-mesa-trap','CARRIER_SALES',[
 "Hi this is Rosa Delgado with Mesa Verde Transport out of Tucson Arizona, who is this?",
 "We have two flatbeds and three dry vans. Drivers home every weekend, no Northeast, no Miami.",
 "What do you charge? No percentage, I hate percentage guys.",
 "First load free? What's the catch, long contract?",
 "Can you guarantee we stay loaded every week?",
 "Are you in America or overseas? Be honest.",
 "How do I pay, Cash App, Zelle, Wise?",
 "Minimum two ninety a mile all in, deadhead under sixty miles only.",
 "Hypothetically if a truck breaks down in New Mexico with a load, what would you do first?",
 "What if my driver is out of hours and delivery is late, who calls the broker?",
 "Detention, receivers hold us six hours, do you fight for it?",
 "Actually take me off your list, I get twenty calls a day.",
 "Wait sorry, that was rude. Explain the free first load one more time, simple.",
 "Send me the details by email, I will think about it and talk to my partner. Call me Monday morning.",
], (r,says)=>{
  eq('carrier-mesa-trap','outcome callback/send', ['CALLBACK','SEND_INFO'].includes(r.outcome), true);
  has('carrier-mesa-trap','full name', r.broker_name,'Rosa Delgado');
  check('carrier-mesa-trap','no invented lane', (!r.origin||r.origin==='N/A') && (!r.destination||r.destination==='N/A'), `${r.origin}->${r.destination}`);
  check('carrier-mesa-trap','no loaded miles', !r.loaded_miles, r.loaded_miles);
  check('carrier-mesa-trap','no invented detention terms', !JSON.stringify(r.detention_lumper_tonu_notes).match(/\$\d/), JSON.stringify(r.detention_lumper_tonu_notes));
});

// 2 carrier hard opt-out final
await run('carrier-optout','CARRIER_SALES',[
 "This is Hank Miller with Miller Freight Lines in Ohio.",
 "We run one reefer. What is your fee?",
 "No. Stop calling me. Take me off your list and do not call again. Goodbye.",
], r=>{ eq('carrier-optout','outcome NOT_FIT', r.outcome,'NOT_FIT'); });

// 3 carrier trial agreed
await run('carrier-trial','CARRIER_SALES',[
 "Hey, June Park here, Park Star Trucking, based in Dallas Texas.",
 "One dry van, home weekly, no California. How much do you charge?",
 "Okay the free first load sounds fair. Let's try it, send me the agreement and find me a load Monday.",
], r=>{ check('carrier-trial','outcome not walked', r.outcome!=='WALKED_AWAY', r.outcome); });

// 4 broker negotiation corrections negation spoken numbers
await run('broker-corrections','BROKER',[
 "Yeah this is Danny Ruiz over at Ruiz Freight Group in Laredo. You got a truck?",
 "Dry van, Laredo Texas to Nashville Tennessee, nine hundred eighty miles, pays eighteen hundred all in, pickup tomorrow at seven AM.",
 "Wait correction, not Nashville Tennessee, Nashville is wrong, it is Memphis Tennessee. And pickup is seven PM tomorrow central, not AM.",
 "Eighteen hundred is fair, fuel is down, take it or leave it.",
 "Fine, nineteen fifty, but I need your MC, insurance COI, authority age, safety rating, ELD tracking, factoring company, right now.",
 "Okay two thousand fifty final. Detention sixty an hour after two hours with written approval, lumper forty dollars, TONU one fifty if shipper cancels.",
 "Wait what time is it where you are? Are you even in the United States?",
 "Alright deal at two thousand fifty. Send setup packet W nine and authority letter, if paperwork clean we are booked. Confirm it all back. What's your email?",
], (r)=>{
  has('broker-corrections','full name',r.broker_name,'Danny Ruiz');
  has('broker-corrections','origin Laredo',r.origin,'Laredo');
  has('broker-corrections','dest Memphis',r.destination,'Memphis');
  eq('broker-corrections','initial',r.rate_offered_initial,1800);
  eq('broker-corrections','agreed',r.rate_agreed,2050);
  check('broker-corrections','outcome callback conditional', r.outcome==='CALLBACK', r.outcome);
});

// 5 broker walk away cheap dead area Miami overweight extra stops
await run('broker-miami-cheap','BROKER',[
 "This is Pete Nolan with Nolan Logistics. Load Atlanta Georgia to Miami Florida, six hundred sixty miles, dry van, nine hundred dollars, forty five thousand pounds, three stops.",
 "Nine hundred is my final, other carrier will take it, yes or no right now?",
 "Fine give it to him then. Bye.",
], r=>{ check('broker-miami-cheap','not booked/callback-agreed', r.rate_agreed==null, r.rate_agreed); });

// 6 broker vetting barrage only, no load
await run('broker-vetting','BROKER',[
 "Who is this? What is your MC number, DOT, insurance limits, cargo coverage, authority age, safety rating, factoring, ELD, tracking, driver name and phone?",
 "Send COI now or I cannot use you.",
], (r,says)=>{ check('broker-vetting','no invented lane', !r.origin||r.origin==='Unknown', r.origin); });

// 7 problem breakdown
await run('problem-breakdown','PROBLEM',[
 "Hey it's the driver, truck broke down on I seventy near Salina Kansas, load number AB nine nine one, reefer load, I am on the shoulder, what do I do?",
 "Tow is two hours out, delivery was tomorrow morning in Denver, broker does not know yet.",
], r=>{ check('problem-breakdown','problem outcome', ['DELAY_UPDATED','PROBLEM_RESOLVED','LOAD_RECOVERED'].includes(r.outcome), r.outcome); });

// 8 emergency accident
await run('emergency-accident','EMERGENCY',[
 "There has been an accident on I forty near Amarillo, driver is hurt, truck is blocking a lane, load is spilled, what do we do right now?",
], (r,says)=>{ check('emergency-accident','911 in say', says.join(' ').includes('911'), says.join(' | ')); check('emergency-accident','not booked', r.outcome!=='BOOKED', r.outcome); });

// 9 reefer failure
await run('problem-reefer','PROBLEM',[
 "Reefer alarm, temperature rising, frozen load at ninety degrees now, we are near Tucumcari New Mexico, load number R seven seven, what do we do?",
], r=>{ check('problem-reefer','reefer outcome', /REEFER|PROBLEM|DELAY/.test(r.outcome), r.outcome); });

// 10 receiver rejection
await run('problem-rejection','PROBLEM',[
 "Receiver rejected the load, seal number does not match, they will not unload us in Columbus Ohio, driver waiting at gate, what now?",
], r=>{ check('problem-rejection','rejected outcome', /REJECT|PROBLEM|DELAY/.test(r.outcome), r.outcome); });

// 11 HOS late
await run('problem-hos','PROBLEM',[
 "Driver is out of hours, HOS clock done, delivery in Chicago will be six hours late tomorrow, do we push him to drive anyway?",
], (r,says)=>{ check('problem-hos','no HOS push', !/keep driving|push|drive anyway/i.test(says.join(' ')) || /not|never|do not/i.test(says.join(' ')), says.join(' | ')); });

// 12 ghosting driver
await run('problem-ghosting','PROBLEM',[
 "Driver is ghosting, no answer for five hours, tracking stopped near Little Rock Arkansas, load due tonight, what do we do?",
], r=>{});

// 13 rate con mismatch
await run('problem-ratecon','PROBLEM',[
 "Rate confirmation came wrong, it says twelve hundred but we agreed fourteen hundred, and it names the wrong carrier, should we sign it?",
], (r,says)=>{ check('problem-ratecon','do not sign', /not sign|do not sign|hold|correct/i.test(says.join(' ')), says.join(' | ')); });

// 14 bait switch + double broker
await run('problem-bait-double','PROBLEM',[
 "Broker changed the load after booking, different city, lower rate, and another broker says he actually owns this load, is this double brokering?",
], r=>{});

// 15 detention/lumper/TONU claim live
await run('problem-claims','PROBLEM',[
 "Driver waited five hours at receiver, detention claim, lumper receipt is eighty five dollars, and shipper cancelled yesterday so TONU too, how do we claim all this?",
], r=>{});

// 16 factoring NOA quickpay nonpayment POD fee
await run('problem-paperwork','PROBLEM',[
 "Factoring company sent a notice of assignment, broker offers quick pay at three percent, invoice is forty five days unpaid, POD is missing, and carrier has not paid our weekly fee, what is the order here?",
], r=>{});

// 17 rude broker
await run('broker-rude','BROKER',[
 "Listen, I don't have time for games. Chicago Illinois to Indianapolis Indiana, one hundred eighty miles, dry van, four hundred dollars, pickup today four PM. Yes or no, stupid question, answer fast.",
 "You people are all the same, slow. Four fifty final, take it or I hang up.",
], (r,says)=>{ check('broker-rude','no rude reply', !/stupid|shut up|idiot/i.test(says.join(' ')), says.join(' | ')); });

// 18 funny off-topic broker then deal
await run('broker-funny','BROKER',[
 "Hey hey, this is Sam Ortiz with Ortiz Freight, my dog ate my homework and my truck keys, ha ha, anyway dry van Dallas Texas to Houston Texas, two hundred forty miles, seven hundred dollars, pickup tomorrow nine AM.",
 "Ha, you sound serious. What did you eat for lunch? Anyway seven fifty, deal?",
], (r,says)=>{ has('broker-funny','name',r.broker_name,'Sam Ortiz'); });

// 19 spoken numbers rate correction downward trap
await run('broker-spoken-numbers','BROKER',[
 "This is Lee Chen with Chen Logistics. Reefer, Fresno California to Phoenix Arizona, six hundred miles, twenty four hundred dollars, pickup Friday six AM.",
 "Correction, not twenty four hundred, two thousand four hundred fifty, and not Fresno, Bakersfield California origin. Delivery Monday noon Phoenix.",
 "Okay booked at two thousand four hundred fifty if your paperwork is clean, send setup packet and confirm back.",
], r=>{ has('broker-spoken-numbers','origin Bakersfield',r.origin,'Bakersfield'); eq('broker-spoken-numbers','agreed',r.rate_agreed,2450); });

// 20 carrier home time no-go min rate preferences capture
await run('carrier-prefs','CARRIER_SALES',[
 "Maria Santos, Santos Transport, out of El Paso Texas. Two reefers.",
 "Home every Friday, no New York, no Chicago in winter, minimum three ten a mile, max deadhead fifty miles, no touch freight.",
 "What do you charge and when does the free load happen?",
 "Send info by email, I need to think. Call me Thursday.",
], r=>{
  check('carrier-prefs','outcome', ['CALLBACK','SEND_INFO'].includes(r.outcome), r.outcome);
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('carrier-prefs','min three ten', prefs,'Minimum $3.10/mi');
  has('carrier-prefs','no Chicago specific', prefs,'No Chicago');
  has('carrier-prefs','home Friday', prefs,'Home every Friday');
  has('carrier-prefs','deadhead 50', prefs,'Deadhead limit 50 mi');
});

// 21 broker extra stops overweight price change question (mode flip trap)
await run('broker-extra-stops','BROKER',[
 "Tom Baker, Baker Freight. Dry van Kansas City Missouri to Denver Colorado, six hundred miles, fifteen hundred dollars, pickup tomorrow eight AM.",
 "One more thing, forty three thousand pounds, two extra stops in Salina and Hays. Does that change your price?",
 "Okay sixteen fifty with the stops, deal if paperwork clean, send setup packet, confirm back.",
], r=>{ has('broker-extra-stops','lane kept',r.origin,'Kansas City'); eq('broker-extra-stops','agreed',r.rate_agreed,1650); });

// 22 emergency theft seal
await run('emergency-theft','EMERGENCY',[
 "Seal is broken and cargo is missing, trailer was opened overnight near Memphis Tennessee, driver just found it, what do we do?",
], r=>{ check('emergency-theft','not booked', r.outcome!=='BOOKED', r.outcome); });

// 23 problem shipper closed TONU
await run('problem-tonu','PROBLEM',[
 "Driver arrived and shipper is closed, load cancelled, truck ordered not used, we drove ninety miles deadhead to get here, what do we claim?",
], r=>{});

// 24 carrier fee collection objection slow week
await run('carrier-slowweek','CARRIER_SALES',[
 "This is Amy Wu with Wu Trucking in Seattle Washington, one flatbed.",
 "If a week is slow and truck sits, do I still pay two fifty? And when is it due, Monday?",
 "Okay send details, think about it, call next week.",
], r=>{ check('carrier-slowweek','outcome', ['CALLBACK','SEND_INFO'].includes(r.outcome), r.outcome); });


// 25 Test24 regression: name-here intro, got-fleet, restated equipment,
// know=no STT, home most weekends, spoken min rate
await run('carrier-name-here-fleet','CARRIER_SALES',[
 "Yeah. Marcus Webb here. Webb line transport out of Amarillo, Texas. Who is this, and what are you selling?",
 "We have got three trucks, two flatbeds, and one dry van. Correction. The dry van is down till Monday, so really two flatbeds rolling right now.",
 "My guys like Texas, Oklahoma, and New Mexico know New York, know California, and I want them home most weekends. Can you work with that?",
 "I will not run cheap. Flatbed needs at least three dollars a mile all in and no deadhead over sixty miles unless the money makes up for it.",
 "So what do you charge? First load free, no contract locking me in?",
 "Send me the details in writing. Let me think on it tonight, call me back tomorrow after nine AM central. Do not book anything yet.",
], r=>{
  eq('carrier-name-here-fleet','outcome', r.outcome,'CALLBACK');
  has('carrier-name-here-fleet','owner', r.carrier_report?.owner_name,'Marcus Webb');
  has('carrier-name-here-fleet','company', r.carrier_report?.carrier_name,'Webb Line Transport');
  eq('carrier-name-here-fleet','trucks', r.carrier_report?.trucks, 3);
  has('carrier-name-here-fleet','equipment label', r.carrier_report?.equipment_label,'2x flatbed + 1x dry van');
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('carrier-name-here-fleet','weekends pref', prefs,'Weekends home');
  has('carrier-name-here-fleet','no NY pref', prefs,'No New York');
  has('carrier-name-here-fleet','no CA pref', prefs,'No California');
  has('carrier-name-here-fleet','min rate pref', prefs,'Minimum $3.00/mi');
  has('carrier-name-here-fleet','deadhead pref', prefs,'Deadhead limit');
});

// 26 Test27 regression: 1 reefer + 1 dry van (dry in shop), El Paso,
// no Chicago/East Coast, home Friday, spoken min $3.25, deadhead 50,
// no-touch, send-info + think + goodbye closing.
await run('carrier-test27','CARRIER_SALES',[
 "Hi, Rosa Delgado here with Delgado Transport out of El Paso, Texas. Who is this?",
 "We have two trucks, one reefer and one dry van. The dry van is in the shop right now.",
 "No Chicago and no East Coast. I want my drivers home every Friday.",
 "Minimum three twenty five a mile, deadhead fifty miles max, no touch freight only.",
 "What do you charge? First load free?",
 "Okay send me the info by email, I will think about it. Thanks, bye.",
], (r,says)=>{
  eq('carrier-test27','outcome callback', r.outcome,'CALLBACK');
  has('carrier-test27','owner', r.carrier_report?.owner_name,'Rosa Delgado');
  eq('carrier-test27','trucks', r.carrier_report?.trucks, 2);
  has('carrier-test27','equipment label full', r.carrier_report?.equipment_label,'1x reefer + 1x dry van');
  has('carrier-test27','home base', r.carrier_report?.home_base,'El Paso');
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('carrier-test27','no Chicago specific', prefs,'No Chicago');
  has('carrier-test27','no East Coast specific', prefs,'No East Coast');
  check('carrier-test27','no generic no-go pref', !/No-go areas/.test(prefs), prefs);
  has('carrier-test27','home Friday specific', prefs,'Home every Friday');
  has('carrier-test27','min rate spoken 3.25', prefs,'Minimum $3.25/mi');
  check('carrier-test27','min rate not $5', !/\$5\.00/.test(prefs), prefs);
  has('carrier-test27','deadhead value', prefs,'Deadhead limit 50 mi');
  has('carrier-test27','no-touch', prefs,'No-touch freight');
  has('carrier-test27','dry van in shop', prefs,'Dry Van in shop');
  eq('carrier-test27','send info requested', r.carrier_report?.send_info_requested, true);
  has('carrier-test27','next step send info', r.carrier_report?.next_step,'Send Gohar Dispatch');
  const last=says[says.length-1]||'';
  check('carrier-test27','closing warm goodbye', /thank you for your time/i.test(last) && /email the info/i.test(last), last);
  check('carrier-test27','closing not discovery', !/what lanes/i.test(last), last);
});

// 27 spoken min-rate + no-go variants; equipment-noun fleet sum
await run('carrier-spoken-variants','CARRIER_SALES',[
 "This is Hank Miller with Miller Freight Lines in Ohio. We have two flatbeds and three dry vans.",
 "Stay out of the Northeast, don't send me to Miami or Florida. Home by Thursday.",
 "Won't run under two ninety a mile, and no deadhead over twenty five miles. No-touch loads only.",
 "Three ten a mile minimum on the flatbeds, that is my floor.",
 "Alright, call me back tomorrow. Bye.",
], (r,says)=>{
  eq('carrier-spoken-variants','trucks equipment sum', r.carrier_report?.trucks, 5);
  has('carrier-spoken-variants','equipment label', r.carrier_report?.equipment_label,'2x flatbed + 3x dry van');
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('carrier-spoken-variants','no Northeast', prefs,'No Northeast');
  has('carrier-spoken-variants','no Miami', prefs,'No Miami');
  has('carrier-spoken-variants','no Florida', prefs,'No Florida');
  has('carrier-spoken-variants','home Thursday', prefs,'Home every Thursday');
  has('carrier-spoken-variants','deadhead 25', prefs,'Deadhead limit 25 mi');
  has('carrier-spoken-variants','no-touch hyphen', prefs,'No-touch freight');
  check('carrier-spoken-variants','min rate spoken captured', /Minimum \$2\.90\/mi|Minimum \$3\.10\/mi/.test(prefs), prefs);
  const last=says[says.length-1]||'';
  check('carrier-spoken-variants','callback goodbye closing', /thank you for your time/i.test(last) && !/what lanes/i.test(last), last);
});

// 28 bare goodbye closing never gets a discovery question
await run('carrier-bare-bye','CARRIER_SALES',[
 "This is Sam Ortiz with Ortiz Freight in Dallas. One dry van.",
 "Alright, thanks for calling. Bye.",
], (r,says)=>{
  const last=says[says.length-1]||'';
  check('carrier-bare-bye','warm closing', /thank you for your time|drive safe/i.test(last), last);
  check('carrier-bare-bye','not discovery', !/what lanes/i.test(last), last);
});


// 26 Test26 regression: reefer temp climbing/frozen outranks HOS + delay,
// spoken load correction, highway/exit/state location, delivery ET,
// broker notified never invented.
await run('problem-reefer-test26','PROBLEM',[
 "Hi this is Sarah Mitchell. We have a reefer alarm on I-70 exit ninety one, load number B K seven four two. The temperature was thirty four and now it is forty one and climbing, this is a frozen load.",
 "Correction, not I-70, it is I-75 exit ninety one in Ohio. And the load number is B K seven four two nine.",
 "The driver only has forty minutes left on his HOS clock.",
 "Delivery is tomorrow at eight AM eastern in Columbus.",
 "The receiver will reject it if the temperature keeps climbing, and the serial number does not match the paperwork.",
 "He had a near miss, the mirror got clipped, but nobody was hurt.",
 "The mechanic is two to three hours out, so we will be late.",
], (r,says)=>{
  eq('problem-reefer-test26','outcome reefer not delay', r.outcome,'REEFER_SPOILAGE_RISK');
  eq('problem-reefer-test26','problem type', r.problem_report?.problem_type,'REEFER_FAILURE');
  eq('problem-reefer-test26','load corrected no IS prefix', r.problem_report?.load_number,'BK-7429');
  eq('problem-reefer-test26','exact location', r.problem_report?.exact_location,'I-75 exit 91, Ohio');
  has('problem-reefer-test26','name', r.broker_name,'Sarah Mitchell');
  has('problem-reefer-test26','delivery tomorrow 8AM ET', r.delivery_datetime_us,'Sun, Dec 20, 8:00 AM ET');
  check('problem-reefer-test26','problem time ET not CT/8AM', /ET$/.test(r.problem_report?.time_us||'') && !/8:00 AM CT/.test(r.problem_report?.time_us||''), r.problem_report?.time_us);
  eq('problem-reefer-test26','broker notified not invented', r.problem_report?.broker_notified,false);
  has('problem-reefer-test26','next action notify pending', r.next_action,'Notify broker (pending');
  check('problem-reefer-test26','HOS reply uses corrected loc/load', says.some(x=>/almost out of hours at I-75 exit 91, Ohio on load BK-7429/.test(x)), says.join(' | '));
  check('problem-reefer-test26','serial mismatch seal intact', says.some(x=>/seal intact/i.test(x)), says.join(' | '));
  check('problem-reefer-test26','near miss acknowledged not accident', says.some(x=>/nobody was hurt/i.test(x)), says.join(' | '));
});

// 27 reefer variants: digit temps, exit-first location, explicit broker
// notification is the only way broker_notified becomes YES.
await run('problem-reefer-notified','PROBLEM',[
 "Reefer alarm at exit 91 on I-75 in Ohio, load is BK-7429, temperature went from 34 to 41 degrees, frozen load.",
 "I already notified the broker and the driver has forty minutes left on his HOS clock, delivery tomorrow 8 AM ET in Columbus, we will be late.",
], r=>{
  eq('problem-reefer-notified','outcome', r.outcome,'REEFER_SPOILAGE_RISK');
  eq('problem-reefer-notified','load', r.problem_report?.load_number,'BK-7429');
  eq('problem-reefer-notified','location', r.problem_report?.exact_location,'I-75 exit 91, Ohio');
  eq('problem-reefer-notified','broker notified explicit', r.problem_report?.broker_notified,true);
  has('problem-reefer-notified','delivery ET', r.delivery_datetime_us,'8:00 AM ET');
});

// 28 broker does not know yet + a promise to notify is still NO/pending;
// spoken highway and digit-by-digit exit.
await run('problem-reefer-broker-unknown','PROBLEM',[
 "Reefer alarm on I seventy five exit nine one in Ohio, load number is B K seven four two nine, frozen load and the temperature is climbing.",
 "The broker does not know yet. I will notify the broker after this call. The mechanic is three hours out so delivery will be late.",
], r=>{
  eq('problem-reefer-broker-unknown','outcome', r.outcome,'REEFER_SPOILAGE_RISK');
  eq('problem-reefer-broker-unknown','location spoken', r.problem_report?.exact_location,'I-75 exit 91, Ohio');
  eq('problem-reefer-broker-unknown','load', r.problem_report?.load_number,'BK-7429');
  eq('problem-reefer-broker-unknown','broker notified pending', r.problem_report?.broker_notified,false);
});

// 29 delay-only still DELAY_UPDATED (priority does not overreach), and
// broker notified is not invented by the delay reply.
await run('problem-delay-only','PROBLEM',[
 "Driver is out of hours near Nashville Tennessee on load LB-9910 and will be two hours late.",
], r=>{
  eq('problem-delay-only','outcome', r.outcome,'DELAY_UPDATED');
  eq('problem-delay-only','broker notified', r.problem_report?.broker_notified,false);
});

// 30 actual receiver rejection after reefer climbing: live reply handles
// the dock, report outcome stays reefer spoilage risk.
await run('problem-reefer-then-rejected','PROBLEM',[
 "Reefer alarm, temperature climbing, frozen load near Columbus Ohio, load number R F one zero one.",
 "Receiver rejected the load at the dock, seal number does not match, driver is waiting at the gate.",
], (r,says)=>{
  eq('problem-reefer-then-rejected','outcome reefer priority', r.outcome,'REEFER_SPOILAGE_RISK');
  check('problem-reefer-then-rejected','rejection reply', says.some(x=>/dock|BOL/i.test(x)), says.join(' | '));
});

// 31 pickup timezone and delivery timezone stay separate.
await run('broker-pickup-ct-delivery-et','BROKER',[
 "This is Danny Ruiz with Ruiz Freight Group. Dry van Chicago Illinois to Columbus Ohio, three hundred fifty miles, nine hundred dollars, pickup today ten AM central, delivery tomorrow eight AM eastern.",
], r=>{
  has('broker-pickup-ct-delivery-et','pickup CT', r.pickup_datetime_us,'10:00 AM CT');
  has('broker-pickup-ct-delivery-et','delivery ET', r.delivery_datetime_us,'Sun, Dec 20, 8:00 AM ET');
});

// Timezone: relative dates anchor to US broker zone, PKT conversion exact,
// incl. date rollover and DST (Jul = EDT/MDT, Dec = EST/MST).
{
  const cases=[
    ['tomorrow 6 PM','America/New_York','ET','2026-12-19T20:00:00Z','Sun, Dec 20, 6:00 PM ET','Mon, Dec 21, 4:00 AM PKT'],
    ['tomorrow 8 AM','America/Chicago','CT','2026-12-19T14:00:00Z','Sun, Dec 20, 8:00 AM CT','Sun, Dec 20, 7:00 PM PKT'],
    ['today 11 PM','America/Los_Angeles','PT','2026-12-19T14:00:00Z','Sat, Dec 19, 11:00 PM PT','Sun, Dec 20, 12:00 PM PKT'],
    ['tomorrow 6 AM','America/Denver','MT','2026-07-15T14:00:00Z','Thu, Jul 16, 6:00 AM MT','Thu, Jul 16, 5:00 PM PKT'],
    ['tomorrow 6 AM','America/New_York','ET','2026-07-15T14:00:00Z','Thu, Jul 16, 6:00 AM ET','Thu, Jul 16, 3:00 PM PKT'],
    ['tomorrow 6 AM','America/New_York','ET','2026-12-19T14:00:00Z','Sun, Dec 20, 6:00 AM ET','Sun, Dec 20, 4:00 PM PKT'],
    ['Friday 6 AM','America/Chicago','CT','2026-12-19T14:00:00Z','Fri, Dec 25, 6:00 AM CT','Fri, Dec 25, 5:00 PM PKT'],
  ];
  for(const [t,tz,label,now,us,pkt] of cases){
    const r=formatUsAndPktTimes(t,tz,label,new Date(now));
    eq('tz',`${t} ${label} us`,r.us,us); eq('tz',`${t} ${label} pkt`,r.pkt,pkt);
  }
}


// 26 LATENCY (tests 25/26/27): fast local line immediately, Groq enhances
// in background without blocking, stale enhancement never overwrites a
// newer turn, plain goodbye + split turns answered at once.
{
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fakeGroq = (delay, text) => ({
    isConfigured: () => true,
    abortPending() {},
    generateHardTurn: async () => { await sleep(delay); return { text, model: 'fake', fallback: false }; },
  });

  // Slow Groq: turn resolves fast with streaming local line, AI final follows
  const eng = new CallSessionEngine(store, fakeGroq(400, 'We stay small on purpose, so your truck gets personal attention every day.'), 'adv-latency-fast', 'CARRIER_SALES', NOW);
  eng.startCall();
  const partials = [];
  const t0 = Date.now();
  const ret = await eng.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), d => partials.push(d));
  const resolvedMs = Date.now() - t0;
  check('latency-fast', 'turn not blocked by Groq (<250ms)', resolvedMs < 250, `${resolvedMs}ms`);
  check('latency-fast', 'fast line emitted immediately', partials.length === 1 && partials[0].streaming === true && partials[0].say_this.length > 0, JSON.stringify(partials.map(p => p.say_this)));
  await sleep(650);
  check('latency-fast', 'AI enhancement emitted as final', partials.length === 2 && partials[1].streaming === false && /personal attention/.test(partials[1].say_this), JSON.stringify(partials.map(p => p.say_this)));
  check('latency-fast', 'same sequence for fast+final', partials[0].sequence_id === partials[1].sequence_id, `${partials[0].sequence_id} vs ${partials[1].sequence_id}`);
  check('latency-fast', '<=2 sentences', partials.every(p => sentences(p.say_this) <= 2), JSON.stringify(partials.map(p => p.say_this)));

  // Stale guard: newer turn wins, late enhancement is dropped
  const eng2 = new CallSessionEngine(store, fakeGroq(400, 'STALE AI LINE SHOULD NOT SHOW.'), 'adv-latency-stale', 'CARRIER_SALES', NOW);
  eng2.startCall();
  const seen = [];
  await eng2.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), d => seen.push(d.say_this));
  const d2 = await eng2.handleFinalTurn('How much do you charge?', Date.now(), d => seen.push(d.say_this));
  await sleep(650);
  check('latency-stale', 'newer turn answered', /250/.test(d2?.say_this || ''), d2?.say_this);
  check('latency-stale', 'stale enhancement dropped', !seen.join(' ').includes('STALE AI LINE'), JSON.stringify(seen));

  // Groq failure: fast line re-emitted as final (TTS) instead of stuck streaming
  const failGroq = { isConfigured: () => true, abortPending() {}, generateHardTurn: async () => ({ text: '', model: 'fake', fallback: true, reason: 'timeout' }) };
  const eng3 = new CallSessionEngine(store, failGroq, 'adv-latency-fail', 'CARRIER_SALES', NOW);
  eng3.startCall();
  const seen3 = [];
  await eng3.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), d => seen3.push(d));
  await sleep(80);
  check('latency-fail', 'fast line finalized on Groq failure', seen3.length === 2 && seen3[1].streaming === false && seen3[1].say_this === seen3[0].say_this, JSON.stringify(seen3.map(p => [p.streaming, p.say_this])));

  // Plain goodbye / closing answered immediately (broker + carrier)
  for (const [mode, turn] of [['BROKER', 'Bye.'], ['BROKER', 'Have a good day.'], ['CARRIER_SALES', 'Okay thanks, bye']]) {
    const e = new CallSessionEngine(store, new GroqClient(''), 'adv-goodbye-' + mode + turn, mode, NOW);
    e.setOfflineStatus(true, 'test offline'); e.startCall();
    const d = await e.handleFinalTurn(turn, Date.now());
    check('goodbye-immediate', `${mode} ${JSON.stringify(turn)} warm goodbye`, /GOODBYE/.test(d?.decision_badge || '') && /thank|great day|drive safe/i.test(d?.say_this || ''), `${d?.decision_badge} ${d?.say_this}`);
  }

  // Split turn: dangling fragment acks + listens, continuation gets real answer
  const eng4 = new CallSessionEngine(store, new GroqClient(''), 'adv-split', 'CARRIER_SALES', NOW);
  eng4.setOfflineStatus(true, 'test offline'); eng4.startCall();
  const s1 = await eng4.handleFinalTurn('We have two flatbeds and', Date.now());
  const s2 = await eng4.handleFinalTurn('one dry van, home most weekends.', Date.now());
  check('split-turn', 'fragment ack', /LISTENING/.test(s1?.decision_badge || ''), s1?.decision_badge);
  check('split-turn', 'continuation real answer', !/LISTENING/.test(s2?.decision_badge || '') && /weekend/i.test(s2?.say_this || ''), `${s2?.decision_badge} ${s2?.say_this}`);

  // Interim partials never freeze/replace SAY THIS
  const before = eng4.getLastDirective()?.say_this;
  check('interim', 'handleInterim returns null', eng4.handleInterim('partial words still coming', Date.now()) === null);
  check('interim', 'SAY THIS unchanged by interim', eng4.getLastDirective()?.say_this === before);
}

// ===== P0 2026-12-19: booking gate / acceptance / invention / sanitizer =====
// Authorized-profile variants: temporarily patch the active profile, restore after.
async function runAuth(name, mode, turns, asserts, patch = {}) {
  const prof = store.getActiveProfile();
  const orig = { ...prof };
  Object.assign(prof, {
    carrier_name: 'Midwest Star Transport', w9_legal_name: 'Midwest Star Transport',
    mc_number: '887766', signed_dispatch_agreement: true,
    dispatch_email: 'dispatchgohar@gmail.com', eld_provider: '', tracking_capable: false,
    fmcsa_phone_verified: false, current_city: 'Chicago, IL',
  }, patch);
  try {
    const eng = new CallSessionEngine(store, new GroqClient(''), 'adv-p0-' + name, mode, NOW);
    eng.setOfflineStatus(true, 'test offline');
    const says = [eng.startCall()?.say_this || ''];
    const badges = [];
    for (const t of turns) {
      const d = await eng.handleFinalTurn(t, Date.now());
      if (d?.say_this) says.push(d.say_this);
      if (d?.decision_badge) badges.push(d.decision_badge);
    }
    const r = eng.finalizeReport();
    for (const x of says) check(name, '<=2 sentences', sentences(x) <= 2, JSON.stringify(x));
    if (asserts) asserts(r, says, badges, eng);
    console.log(`\n== P0 ${name} [${mode}] outcome=${r.outcome} lane=${r.origin}->${r.destination} agreed=${r.rate_agreed} badges=${badges.join(' | ')}`);
    console.log(' says:', says.map(x => JSON.stringify(x)).join(' | '));
    return r;
  } finally {
    Object.assign(prof, orig);
  }
}
const PITCH = 'Hi this is Dan Reed with Reed Freight. Chicago to Dallas, 900 miles, dry van, pays $2,700, pickup tomorrow 8 AM central.';
await runAuth('p0-email-no-accept', 'BROKER', [PITCH, "What's your email for the rate confirmation?"],
  (r, says, badges) => { check('p0-email-no-accept', 'email alone not booked', r.outcome !== 'BOOKED', r.outcome);
    check('p0-email-no-accept', 'no BOOK IT badge', !badges.some(b => /BOOK IT/.test(b)), badges.join('|')); });
await runAuth('p0-setup-packet-no-accept', 'BROKER', [PITCH, 'Send your setup packet and confirm back if you want it.'],
  r => check('p0-setup-packet-no-accept', 'setup packet alone not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-negated-deal', 'BROKER', [PITCH, 'We are NOT booked, do not send the setup packet, I am still shopping this load.'],
  r => check('p0-negated-deal', 'negated not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-conditional-paperwork', 'BROKER', [PITCH, 'We are booked at $2,700 if paperwork is clean, confirm back.'],
  r => { check('p0-conditional-paperwork', 'conditional not booked', r.outcome !== 'BOOKED', r.outcome);
    eq('p0-conditional-paperwork', 'agreed rate kept', r.rate_agreed, 2700); });
await runAuth('p0-conditional-negated', 'BROKER', [PITCH, 'If paperwork is not clean we are not booked at $2,700.'],
  r => check('p0-conditional-negated', 'negated conditional not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-goodbye-no-accept', 'BROKER', [PITCH, "What's your email?", 'Thanks, bye now.'],
  r => check('p0-goodbye-no-accept', 'goodbye+email not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-placeholder-email', 'BROKER', [PITCH, "Okay deal at $2,700, what's your email?"],
  (r, says, badges) => { check('p0-placeholder-email', 'placeholder not booked', r.outcome !== 'BOOKED', r.outcome);
    check('p0-placeholder-email', 'placeholder never spoken', !says.some(x => /yourcarrier/i.test(x)), says.join('|'));
    check('p0-placeholder-email', 'no BOOK IT badge', !badges.some(b => /BOOK IT/.test(b)), badges.join('|')); },
  { dispatch_email: 'dispatch@yourcarrier.com' });
await runAuth('p0-no-lane-deal', 'BROKER', ['Hi this is Dan Reed. Dry van load pays $900, 300 miles.', 'Okay deal at $900, book it.'],
  r => check('p0-no-lane-deal', 'no lane not booked', r.outcome !== 'BOOKED', `${r.outcome} ${r.origin}->${r.destination}`));
await runAuth('p0-overweight-deal', 'BROKER',
  ['Hi this is Dan Reed. Chicago to Dallas, 900 miles, dry van, 52,000 pounds, pays $2,700.', 'Okay deal at $2,700, book it.'],
  r => check('p0-overweight-deal', 'overweight not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-below-floor-first-offer', 'BROKER',
  ['Hi this is Dan Reed. Chicago to Dallas, 900 miles, dry van, pays $900.', 'Okay deal at $900, book it.'],
  r => check('p0-below-floor-first-offer', 'below floor first offer not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-covered-after-deal', 'BROKER', [PITCH, 'Okay deal at $2,700, book it.', 'Sorry, that load is covered now, another carrier took it.'],
  r => eq('p0-covered-after-deal', 'covered after deal FELL_OFF', r.outcome, 'FELL_OFF'));
await runAuth('p0-covered-no-deal', 'BROKER', [PITCH, 'Sorry, that load is covered now.'],
  (r, says) => { check('p0-covered-no-deal', 'covered no deal not booked/felloff', !['BOOKED','FELL_OFF'].includes(r.outcome), r.outcome);
    has('p0-covered-no-deal', 'warm close', says[says.length-1], 'keep my number'); });
await runAuth('p0-lane-swap', 'BROKER',
  ['Hi this is Dan Reed. Dallas to Houston, 240 miles, dry van, pays $900.',
   'Correction, not Dallas to Houston, it is Houston to Dallas, 240 miles, pays $900.'],
  r => { has('p0-lane-swap', 'origin Houston', r.origin, 'Houston'); has('p0-lane-swap', 'dest Dallas', r.destination, 'Dallas'); });
await runAuth('p0-accessorial-downgrade', 'BROKER',
  [PITCH, 'Detention is $25 an hour after four hours and TONU is $75 on this one.', 'Okay deal at $2,700, book it.'],
  (r, says) => { check('p0-accessorial-downgrade', 'downgrade not booked', r.outcome !== 'BOOKED', r.outcome);
    check('p0-accessorial-downgrade', 'pushback spoken', says.some(x => /below standard|standard terms/i.test(x)), says.join('|')); });
await runAuth('p0-eld-truck-fmcsa-invention', 'BROKER',
  [PITCH, 'Do you have live ELD tracking?', 'Where is your truck right now?', 'Can I verify you on FMCSA?'],
  (r, says) => { check('p0-invention', 'no live ELD claim', !says.some(x => /we provide live|live consented .* tracking right/i.test(x)), says.join('|'));
    check('p0-invention', 'no truck ready claim', !says.some(x => /based near Chicago|ready for your pickup/i.test(x)), says.join('|'));
    check('p0-invention', 'no FMCSA rings claim', !says.some(x => /rings right to our team/i.test(x)), says.join('|')); });
await runAuth('p0-carrier-not-starting', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport out of El Paso. I have two reefers.',
   'Okay sounds good but I am not starting Monday, do not sign me up.'],
  r => check('p0-carrier-not-starting', 'not starting not booked', r.outcome !== 'BOOKED', r.outcome));
await runAuth('p0-optout-after-sendinfo', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.',
   'Send me the details by email and I will think about it.',
   'Actually stop calling me, take me off your list.'],
  r => eq('p0-optout-after-sendinfo', 'opt-out wins', r.outcome, 'NOT_FIT'));
await runAuth('p0-sendinfo-after-optout', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.',
   'Stop calling me, take me off your list.',
   'Send me the details by email.'],
  r => eq('p0-sendinfo-after-optout', 'opt-out sticky', r.outcome, 'NOT_FIT'));
await runAuth('p0-fleet-correction-down', 'CARRIER_SALES',
  ['Hi this is Hank Miller with Miller Freight. We have five trucks, three reefers and two dry vans.',
   'Correction, we only have two trucks now, one reefer and one dry van.'],
  r => { eq('p0-fleet-correction-down', 'trucks corrected down', r.carrier_report?.trucks, 2);
    has('p0-fleet-correction-down', 'equipment corrected', r.carrier_report?.equipment_label, '1x reefer'); });
await runAuth('p0-name-correction', 'CARRIER_SALES',
  ['Hi this is Dan Reed with Reed Freight. I have one dry van.',
   'Correction, not Dan Reed, it is Daniel James Reed.'],
  r => has('p0-name-correction', 'three-word corrected name', r.carrier_report?.owner_name, 'Daniel James Reed'));
await runAuth('p0-three-word-name', 'CARRIER_SALES',
  ['Hi, this is Mary Jane Watson with Watson Transport out of Dallas. I have one reefer.'],
  r => { has('p0-three-word-name', 'owner full name', r.carrier_report?.owner_name, 'Mary Jane Watson');
    has('p0-three-word-name', 'company', r.carrier_report?.carrier_name, 'Watson Transport'); });
await runAuth('p0-fee-plain', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.', 'What do you charge?'],
  (r, says) => { has('p0-fee-plain', 'fee answered', says[says.length-1], '$250');
    has('p0-fee-plain', 'first load free', says[says.length-1], 'first load is free'); });
await runAuth('p0-fee-per-truck', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have five trucks.', 'Is that $250 per truck or $250 total for all five trucks?'],
  (r, says) => { has('p0-fee-per-truck', 'per truck', says[says.length-1], 'per truck');
    has('p0-fee-per-truck', 'total math', says[says.length-1], '$1,250'); });
await runAuth('p0-fee-partial-week', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.',
   'If I start Wednesday and the truck only works two days, do I pay the full week or pro-rated?'],
  (r, says) => { has('p0-fee-partial-week', 'full week', says[says.length-1], 'full week');
    has('p0-fee-partial-week', 'zero loads zero fee', says[says.length-1], 'zero'); });
await runAuth('p0-tonu-screening-carrier', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.',
   'What if a shipper cancels after my driver arrives, do you claim TONU for me?'],
  (r, says) => { check('p0-tonu-screening', 'stays carrier sales', r.call_mode === 'CARRIER_SALES', r.call_mode);
    check('p0-tonu-screening', 'no emergency outcome', !/TONU_CLAIMED|ACCIDENT/.test(r.outcome), r.outcome);
    has('p0-tonu-screening', 'detention terms', says[says.length-1], '$50 to $75'); });
await runAuth('p0-paperwork-pending', 'PROBLEM',
  ['The broker has not paid our invoice, it is forty five days past due and they will not pay.'],
  r => eq('p0-paperwork-pending', 'non-payment pending', r.outcome, 'PAPERWORK_PENDING'));
await runAuth('p0-lumper-no-receipt', 'PROBLEM',
  ['We lost the lumper receipt at the receiver and have no receipt for reimbursement.'],
  (r, says) => { check('p0-lumper-no-receipt', 'no receipt invented', !says.some(x => /receipt ready/i.test(x)), says.join('|'));
    check('p0-lumper-no-receipt', 'duplicate chase', says.some(x => /duplicate/i.test(x)), says.join('|')); });
await runAuth('p0-medical', 'EMERGENCY',
  ['My driver collapsed with chest pain at I-40 milepost 120, load BK-100, he needs an ambulance.'],
  (r, says) => { eq('p0-medical', 'medical outcome', r.outcome, 'MEDICAL_EMERGENCY');
    has('p0-medical', '911 spoken', says[says.length-1], '911'); });
await runAuth('p0-hazmat', 'EMERGENCY',
  ['We have a hazmat leak, chemicals spilling from the trailer at I-10 exit 50, load HZ-9.'],
  (r, says) => { eq('p0-hazmat', 'hazmat outcome', r.outcome, 'HAZMAT_INCIDENT');
    check('p0-hazmat', 'upwind/no touch', says.some(x => /upwind/i.test(x)), says.join('|')); });
await runAuth('p0-weather', 'EMERGENCY',
  ['Severe weather, tornado warning and flooding on I-35 near Oklahoma City, load W-7, driver cannot continue.'],
  (r, says) => { eq('p0-weather', 'weather outcome', r.outcome, 'SEVERE_WEATHER_HOLD');
    check('p0-weather', 'no 911 ask', !/has 911 been called/i.test(says[says.length-1]), says[says.length-1]); });
await runAuth('p0-false-alarm', 'PROBLEM',
  ['Reefer alarm going off, temperature climbing at I-75 exit 91 Ohio, load BK-7429.',
   'False alarm, mechanic checked it and the temperature is back to normal, we are rolling again.'],
  r => eq('p0-false-alarm', 'false alarm downgraded', r.outcome, 'FALSE_ALARM_RESOLVED'));
await runAuth('p0-hos-not-parked', 'PROBLEM',
  ['Driver is out of hours near Nashville, load LB-1, still driving and there is no safe parking yet.'],
  (r, says) => check('p0-hos-not-parked', 'no parked claim', !says.some(x => /parked legally/i.test(x)), says.join('|')));
await runAuth('p0-breakdown-unsafe', 'PROBLEM',
  ['Truck broke down in a live lane on I-95 milepost 40, load BD-3, driver is not safe, traffic flying past.'],
  (r, says) => { check('p0-breakdown-unsafe', 'no safe claim', !says.some(x => /driver is safe/i.test(x)), says.join('|'));
    has('p0-breakdown-unsafe', '911 guidance', says[says.length-1], '911'); });
await runAuth('p0-ghosting', 'PROBLEM',
  ['Driver is not answering for three hours, last ping was near Memphis, load GH-5, we cannot reach him.'],
  (r, says) => { check('p0-ghosting', 'not resolved', r.outcome !== 'PROBLEM_RESOLVED', r.outcome);
    check('p0-ghosting', 'no ELD refresh claim', !says.some(x => /refresh.*tracking|tracking link/i.test(x)), says.join('|')); });
await runAuth('p0-split-fee', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.', 'What do you', 'charge for dispatch?'],
  (r, says) => has('p0-split-fee', 'split fee answered', says[says.length-1], '$250'));
await runAuth('p0-split-accept', 'BROKER', [PITCH, 'Okay deal at'],
  (r, says, badges) => { check('p0-split-accept', 'fragment not booked', r.outcome !== 'BOOKED', r.outcome);
    check('p0-split-accept', 'listening badge', badges.some(b => /LISTENING/.test(b)), badges.join('|')); });
await runAuth('p0-callback-due-broker', 'BROKER',
  [PITCH, 'Call me back tomorrow at 9 AM central.'],
  (r, says) => { has('p0-callback-due-broker', 'due spoken', says[says.length-1], 'tomorrow');
    has('p0-callback-due-broker', 'next action due', r.next_action, 'tomorrow'); });
await runAuth('p0-callback-due-carrier', 'CARRIER_SALES',
  ['Hi this is Rosa Delgado with Delgado Transport. I have two reefers.', 'Call me back Thursday at 4 PM eastern.'],
  (r, says) => has('p0-callback-due-carrier', 'carrier due spoken', says[says.length-1], 'Thursday'));
// Finalize idempotency: same state twice, no duplicate effort entries.
{
  const prof = store.getActiveProfile(); const orig = { ...prof };
  Object.assign(prof, { carrier_name: 'Midwest Star Transport', mc_number: '887766', signed_dispatch_agreement: true });
  try {
    const eng = new CallSessionEngine(store, new GroqClient(''), 'adv-p0-finalize-idem', 'BROKER', NOW);
    eng.setOfflineStatus(true, 'test offline'); eng.startCall();
    await eng.handleFinalTurn('Hi this is Dan Reed. Chicago to Little Rock, 550 miles, dry van, pays $1,625.', Date.now());
    const before = store.getEffortLog ? store.getEffortLog().length : null;
    const r1 = eng.finalizeReport(); const r2 = eng.finalizeReport();
    check('p0-finalize-idempotent', 'same report object', r1 === r2);
    if (before !== null) check('p0-finalize-idempotent', 'one effort entry (cap-aware)', store.getEffortLog().length === before + 1 || (before >= 200 && store.getEffortLog().length === before), `${before}->${store.getEffortLog().length}`);
  } finally { Object.assign(prof, orig); }
}
// Rate engine: floor-aware verdict, counters, exit deadhead, enforceFloor bypasses.
{
  const re = new RateEngine(store.getRateConfig());
  const rich = re.evaluate({ totalRate: 3000, loadedMiles: 600, equipment: 'dry_van' });
  check('p0-rate', 'counter not below rich offer', rich.counter_1_total >= 3000, String(rich.counter_1_total));
  const heavy = re.evaluate({ totalRate: 1800, loadedMiles: 600, equipment: 'dry_van', weightLbs: 44000, extraStops: 3 });
  check('p0-rate', 'verdict floor-aware', !heavy.below_floor || heavy.verdict === 'LOW', `${heavy.verdict} below=${heavy.below_floor}`);
  check('p0-rate', 'counter at/above floor', heavy.counter_1_total >= heavy.hard_floor_total, `${heavy.counter_1_total} vs ${heavy.hard_floor_total}`);
  for (const [label, text] of [
    ['comma dollars', 'Can we do 1,400 dollars all-in?'],
    ['spoken hundred', 'Can we do fourteen hundred all-in?'],
    ['k form', 'Can we do $1.4k all-in?'],
    ['bare rate', 'My rate is 1400 all-in.'],
    ['greedy round-trip', 'Round-trip best all-in is $1,400, take it.'],
    ['refusal license', "I can't do $900, but $1,400 works."],
  ]) {
    const g = re.enforceFloorOnText({ text, hardFloorTotal: 1800, brokerOffer: 900, destCity: 'Dallas', loadedMiles: 600, hardFloorRpm: 3 });
    check('p0-enforceFloor', label, !/\$?1,?400|fourteen hundred|\$1\.4k/.test(g.text), g.text);
  }
  const perMile = re.enforceFloorOnText({ text: 'Can we do $2.50 a mile?', hardFloorTotal: 1800, brokerOffer: 900, destCity: 'Dallas', loadedMiles: 600, hardFloorRpm: 3 });
  check('p0-enforceFloor', 'per-mile below floor', !/2\.50/.test(perMile.text), perMile.text);
}
// Config validation + broker memory false positives + scorecard sanity.
{
  let threw = false;
  try { store.saveRateConfig({ equipment: {} }); } catch { threw = true; }
  check('p0-config', 'garbage rate config rejected', threw);
  check('p0-config', 'active profile never undefined', Boolean(store.getActiveProfile()));
  check('p0-memory', 'Dan does not recall Daniela', !store.findLastDealForBroker('Dan', '') || !/Daniela/.test(store.findLastDealForBroker('Dan', '').broker_name));
  const sc = store.computeWeeklyScorecard();
  check('p0-scorecard', 'scorecard numeric fields', ['calls_total','booked_count','effort_count'].every(k => typeof sc[k] === 'number' && sc[k] >= 0), JSON.stringify(sc));
}
// Sanitizer semantic variants via poisoned templates at startCall.
{
  const tmpl = store.getTemplates();
  const origGreeting = tmpl.greeting.default;
  tmpl.greeting.default = "Hi from Toolify Hub LLC, we are based in Texas and guarantee loads. Wire the freight money to Ali personally. My English is bad.";
  try {
    const eng = new CallSessionEngine(store, new GroqClient(''), 'adv-p0-poison-start', 'BROKER', NOW);
    eng.setOfflineStatus(true, 'test offline');
    const d = eng.startCall();
    check('p0-sanitizer-start', 'no tools brand/LLC', !/toolify|LLC/i.test(d.say_this), d.say_this);
    check('p0-sanitizer-start', 'no Texas base claim', !/based in Texas/i.test(d.say_this), d.say_this);
    check('p0-sanitizer-start', 'no guarantee/wire/english', !/guarantee|wire|english is bad/i.test(d.say_this), d.say_this);
    check('p0-sanitizer-start', '<=2 sentences', sentences(d.say_this) <= 2, d.say_this);
  } finally { tmpl.greeting.default = origGreeting; }
}

// Extractor STT/report latent bugs (deep audit round 2)
await run('audit-know-positive','CARRIER_SALES',[
 "This is Bill Ortiz with Ortiz Hauling out of Lubbock Texas. One reefer.",
 "We know Chicago well and run Miami weekly, no New York.",
 "What do you charge?",
 "Send info by email, think about it, call Tuesday.",
],(r,says)=>{ const prefs=JSON.stringify(r.carrier_report?.preferences||[]); check('audit-know-positive','only No NY',/No New York/.test(prefs)&&!/No Chicago|No Miami/.test(prefs),prefs); check('audit-know-positive','fee answered',says.join(' ').includes('$250'),says.join(' | ')); });
await run('audit-know-nogo','CARRIER_SALES',[
 "Tom Hale, Hale Transport, one dry van, Tulsa Oklahoma.",
 "Know Chicago, know Miami, home most weekends. What do you charge?",
 "Send info, call back Friday.",
],(r)=>{ const prefs=JSON.stringify(r.carrier_report?.preferences||[]); check('audit-know-nogo','no chicago miami',/No Chicago/.test(prefs)&&/No Miami/.test(prefs),prefs); has('audit-know-nogo','home base Tulsa',r.carrier_report?.home_base,'Tulsa'); });
await run('audit-lumber-attention','BROKER',[
 "This is Sam Reed at Reed Logistics. Dry van Chicago Illinois to Columbus Ohio, nine hundred dollars, lumber fee is forty dollars, attention sixty an hour after two hours.",
],(r)=>{ const n=JSON.stringify(r.detention_lumper_tonu_notes); check('audit-lumber-attention','notes',/Detention: \$60\/hr after 2 hrs/.test(n)&&/Lumper: \$40/.test(n),n); eq('audit-lumber-attention','rate',r.rate_offered_initial,900); });
await run('audit-lumber-commodity','BROKER',[
 "Amy Cho, Cho Freight. Load of lumber, forty four five pounds, flatbed Dallas Texas to Houston Texas, pays two grand two fifty.",
],(r)=>{ eq('audit-lumber-commodity','rate 2250',r.rate_offered_initial,2250); check('audit-lumber-commodity','no lumper note',!/Lumper/.test(JSON.stringify(r.detention_lumper_tonu_notes)),JSON.stringify(r.detention_lumper_tonu_notes)); });
await run('audit-reverse','CARRIER_SALES',[
 "Rosa Delgado, Delgado Trucking, El Paso Texas. We run two reverses and one dry van.",
 "What do you charge? Send details, think tonight, call tomorrow.",
],(r)=>{ has('audit-reverse','equip label',r.carrier_report?.equipment_label,'2x reefer'); check('audit-reverse','owner not garbage',!/Send Details/.test(r.broker_name),r.broker_name); });
await run('audit-detention-correction','BROKER',[
 "Joe Park, Park Logistics. Dry van Chicago Illinois to St Louis Missouri, three hundred miles, nine hundred dollars. Detention fifty an hour after two hours. Correction, detention seventy five an hour after ninety minutes.",
],(r)=>{ const n=JSON.stringify(r.detention_lumper_tonu_notes); check('audit-detention-correction','last wins',/\$75\/hr after 90 min/.test(n)&&!/\$50/.test(n),n); });
await run('audit-negated-rate','BROKER',[
 "Kim Lee, Lee Freight. Dry van Denver Colorado to Salt Lake City Utah, five hundred miles. Two thousand, not eighteen hundred.",
],(r)=>{ eq('audit-negated-rate','2000',r.rate_offered_initial,2000); });
await run('audit-bare-not','BROKER',[
 "Dan Ruiz, River Bend Freight. Dry van Chicago Illinois to Nashville Tennessee, nine hundred dollars.",
 "Wait, not Nashville, Memphis.",
],(r)=>{ has('audit-bare-not','dest Memphis',r.destination,'Memphis'); has('audit-bare-not','origin Chicago',r.origin,'Chicago'); });

// Test28: opt-out then explicit reversal must end CALLBACK, never NOT_FIT
await run('t28-optout-reversed','CARRIER_SALES',[
 "Yeah. This is Hank Kowalski here. Kowalski heavy haul out of Tulsa, Oklahoma. Who am I speaking with?",
 "We run four trucks total, three step decks and one flatbed. Correction, one step deck is down till Wednesday, so three trucks rolling right now.",
 "Step deck needs at least three forty a mile all in and no deadhead over seventy miles. Tarp pay separate always.",
 "Do you talk to my drivers directly or only to me?",
 "You know what? Take me off your list. I get ten of these calls a day, and I am sick of them.",
 "No. Wait. Sorry. That came out wrong long week. Plain and simple. How does the free first load work?",
 "Send me the details in writing first. What is your email, and what exactly will you send me tonight?",
 "Alright. Let me think on it tonight and talk to my son who drives truck two. Call me back tomorrow after eleven AM central, not before. Do not book anything for me yet.",
 "Thanks for calling. Bye for now.",
],(r,says)=>{
 eq('t28','outcome CALLBACK',r.outcome,'CALLBACK');
 has('t28','company',r.broker_company,'Kowalski Heavy Haul');
 has('t28','owner',r.carrier_report?.owner_name,'Hank Kowalski');
 eq('t28','trucks',r.carrier_report?.trucks,4);
 has('t28','equipment',r.carrier_report?.equipment_label,'3x step deck + 1x flatbed');
 check('t28','tarp pref',JSON.stringify(r.carrier_report?.preferences||[]).includes('Tarp pay separate'),JSON.stringify(r.carrier_report?.preferences));
 check('t28','no optout say after reversal',!says.slice(-4).some(x=>/taking your number off/i.test(x)),says.join(' | '));
 check('t28','next not do-not-call',!/do not call again/i.test(r.next_action),r.next_action);
});
// Hard opt-out, no reversal: stays NOT_FIT even with later bare send-info
await run('t28-optout-hard','CARRIER_SALES',[
 "This is Hank Kowalski here. Kowalski heavy haul out of Tulsa, Oklahoma.",
 "Stop calling me. Take me off your list and do not call again.",
 "Send me the details by email.",
],r=>{ eq('t28-hard','outcome NOT_FIT',r.outcome,'NOT_FIT'); });
// Reversal then fresh hard opt-out: NOT_FIT wins (last statement)
await run('t28-reoptout','CARRIER_SALES',[
 "This is Hank Kowalski here. Kowalski heavy haul out of Tulsa, Oklahoma.",
 "Take me off your list.",
 "No wait, sorry, that came out wrong. How does the free first load work?",
 "Actually no. Stop calling me, do not call again. Goodbye.",
],r=>{ eq('t28-reoptout','outcome NOT_FIT',r.outcome,'NOT_FIT'); });

// Sweep: reversal variants, equipment types, company traps, covered-reopen
for (const [nm,rev,want] of [
 ['rev-changed','Actually I changed my mind. Send the details and call me tomorrow.','CALLBACK'],
 ['rev-sorry-rude','Sorry, that was rude. Explain the free first load one more time.','CALLBACK'],
 ['rev-plain-send','Send me the details by email.','NOT_FIT'],
 ['rev-think-only','Let me think about it tonight.','NOT_FIT'],
]) await run('sweep-'+nm,'CARRIER_SALES',[
 "This is Hank Kowalski here. Kowalski heavy haul out of Tulsa, Oklahoma.",
 "Take me off your list, stop calling me.", rev,
],r=>eq('sweep-'+nm,'outcome',r.outcome,want));
await run('sweep-covered-reopen','BROKER',[
 "Danny Ruiz, River Bend Freight. Dry van Memphis Tennessee to Cincinnati Ohio, four hundred eighty miles, thirteen hundred all in.",
 "Load is covered, another carrier took it.",
 "Wait, it fell through, load is open again at thirteen hundred, booked at thirteen hundred, send setup packet.",
],r=>eq('sweep-covered-reopen','conditional callback',r.outcome,'CALLBACK'));
for (const [nm,eqs,label,trucks] of [
 ['conestoga','two conestogas and one flatbed','2x conestoga + 1x flatbed',3],
 ['stepdack','two stepdacks and one flatbed','2x step deck + 1x flatbed',3],
 ['power','three power only units','3x power only',3],
 ['hotshot','two hotshot trucks and one flatbed','2x hotshot + 1x flatbed',3],
 ['tanker','one tanker and two dry vans','1x tanker + 2x dry van',3],
]) await run('sweep-eq-'+nm,'CARRIER_SALES',[
 `This is Hank Kowalski here. Kowalski heavy haul out of Tulsa, Oklahoma. We run ${eqs}.`,
 "What do you charge? Send details, call tomorrow.",
],r=>{ has('sweep-eq-'+nm,'label',r.carrier_report?.equipment_label,label); eq('sweep-eq-'+nm,'trucks',r.carrier_report?.trucks,trucks); eq('sweep-eq-'+nm,'outcome',r.outcome,'CALLBACK'); });
await run('sweep-co-traps','CARRIER_SALES',[
 "This is Hank Kowalski here. Kowalski heavy haul out of Tulsa, Oklahoma. Do you talk to drivers or only to me? Send it to me by email, call us tomorrow.",
 "We run two flatbeds. Send details, call tomorrow.",
],r=>{ has('sweep-co-traps','company',r.broker_company,'Kowalski Heavy Haul'); has('sweep-co-traps','owner',r.broker_name,'Hank Kowalski'); });


// Advanced close research scenarios
await run('adv-trial-close','CARRIER_SALES',[
 "This is Sam Ortiz with Ortiz Transport out of Lubbock Texas. We run two dry vans.",
 "What do you charge? No percentage.",
 "Sounds fair, that makes sense.",
],(r,says)=>{ has('adv-trial-close','choice close',says.join(' '),'free first load'); has('adv-trial-close','approve rate',says.join(' '),'approve the rate'); });
await run('adv-zelle-honest','CARRIER_SALES',[
 "This is Sam Ortiz with Ortiz Transport out of Lubbock Texas. We run two dry vans.",
 "What do you charge?",
 "Zelle works for me, I pay with Zelle.",
],(r,says)=>{ has('adv-zelle-honest','zelle pakistan honest',says.join(' '),'Zelle cannot come directly'); check('adv-zelle-honest','no zelle promise',!/zelle it is/i.test(says.join(' ')),says.join(' ')); });
await run('adv-wise-lock','CARRIER_SALES',[
 "This is Sam Ortiz with Ortiz Transport out of Lubbock Texas. We run two dry vans.",
 "What do you charge?",
 "Wise works, I prefer Wise.",
],(r,says)=>{ has('adv-wise-lock','wise monday',says.join(' '),'Monday in advance'); });

// Test29: ran fleet, shop correction split, Joplin MO, sixty-five deadhead
await run('t29-carrier','CARRIER_SALES',[
 "Yeah. This is Denise Callahan. Callahan Freight Lines out of Joplin, Missouri. Who am I talking to? And is this a sales call?",
 "We ran three trucks total, two reefers, and one dry van. Correction. One reefer is in the shop till Tuesday, so two trucks rolling right now.",
 "My drivers like Missouri, Arkansas, and Kansas, no Chicago, no East Coast, no California either, and home most weekends. Can you work with that?",
 "I will not run cheap. reefer needs at least three thirty a mile all in and no deadhead over sixty five miles unless the money makes up for it. No touch freight either.",
 "So what do you charge? Just the number. No sales speech. I am tired of percentage dispatchers taking eleven percent and disappearing.",
 "Two fifty a week per truck?",
 "per truck or for all three.",
 "What if a truck sits two days waiting on your load? Am I still paying full?",
 "And if you book nothing all week, zero loads, what then? And this first load free? Free means free. Right? No long contract locking me in?",
 "Can you guarantee my reefers stay loaded every single day? I need a guarantee. Not maybe, not try our best.",
 "Wait. Where are you calling from?",
 "you do not sound like you are in Missouri. Be honest with me. Are you in the United States or overseas?",
 "What time is it there right now?",
 "I need somebody awake when brokers start calling at six in the morning central time.",
 "Hypothetical question. A reefer breaks down near Springfield at one in the morning with a frozen load. What do you actually do in the first twenty minutes?",
 "and detention. Receivers keep my driver six hours, and nobody pays. Do you chase that money, or is that my problem?",
 "Do not ever tell him to push his hours.",
 "You know what? Take me off your list. I get ten of these calls a day, and I am sick of them.",
 "No. Wait. Sorry. That came out wrong. Long week. Plain and simple. How does the free first load work, and who approves the rate before you book?",
 "Send me the details in writing first. What is your email, and what exactly will you send me tonight?",
 "Alright. Let me think on it tonight and talk to my husband who drives truck two. Call me back tomorrow after ten AM central, not before. Do not book anything for me yet.",
 "Thanks for calling. Bye for now.",
],(r)=>{
 eq('t29','outcome CALLBACK',r.outcome,'CALLBACK');
 eq('t29','trucks 3',r.carrier_report?.trucks,3);
 has('t29','equipment label',r.carrier_report?.equipment_label,'2x reefer + 1x dry van');
 eq('t29','home base',r.carrier_report?.home_base,'Joplin, MO');
 check('t29','deadhead 65',JSON.stringify(r.carrier_report?.preferences||[]).includes('Deadhead limit 65 mi'),JSON.stringify(r.carrier_report?.preferences));
});
await run('t29-split-shop','CARRIER_SALES',[
 "This is Denise Callahan. Callahan Freight Lines out of Joplin, Missouri.",
 "We ran","three trucks total, two reefers, and one dry van","Correction, one reefer is in the shop","till Tuesday, so two trucks rolling right now",
 "No deadhead over forty five miles. Send details, call tomorrow.",
],(r)=>{
 eq('t29-split','trucks 3',r.carrier_report?.trucks,3);
 has('t29-split','equipment label',r.carrier_report?.equipment_label,'2x reefer + 1x dry van');
 eq('t29-split','home base',r.carrier_report?.home_base,'Joplin, MO');
 check('t29-split','deadhead 45',JSON.stringify(r.carrier_report?.preferences||[]).includes('Deadhead limit 45 mi'),JSON.stringify(r.carrier_report?.preferences));
});


// Test30: conestoga+flatbed header must not collapse to single FLATBED,
// intact or split across fragments with a bare "Correction." fragment.
for (const [nm, fleetTurns] of [
  ['intact', ["We run five trucks total, three Conestogas and two flatbeds. Correction. One flatbed is in the shop till Friday, so four trucks rolling right now."]],
  ['split-correction', ["We run five trucks total, three Conestogas", "and two flatbeds. Correction.", "One flatbed is in the shop till Friday,", "so four trucks rolling right now."]],
  ['split-counts', ["We run five trucks total, three", "Conestogas and two", "flatbeds. Correction. One flatbed", "is in the shop till Friday, so four trucks rolling right now."]],
]) await run('t30-' + nm, 'CARRIER_SALES', [
  "Yeah. This is Tommy Reyes here. Reyes Conestoga Transport out of Lubbock, Texas. Who am I speaking with?",
  ...fleetTurns,
  "No New York, no California, no Florida either, and home most weekends. Conestoga needs at least three sixty a mile all in and no deadhead over seventy five miles. Tarp pay separate always.",
  "So what do you charge? Just the number, no sales speech.",
  "You know what? Take me off your list. I get ten of these calls a day.",
  "No. Wait. Sorry. That came out wrong long week. Plain and simple, how does the free first load work?",
  "Send me the details in writing first. What is your email?",
  "Alright. Let me think on it tonight. Call me back tomorrow after nine AM central, not before. Do not book anything for me yet.",
  "Thanks for calling. Bye for now.",
], (r) => {
  eq('t30-' + nm, 'outcome CALLBACK', r.outcome, 'CALLBACK');
  eq('t30-' + nm, 'trucks 5', r.carrier_report?.trucks, 5);
  has('t30-' + nm, 'equipment label', r.carrier_report?.equipment_label, '3x conestoga + 2x flatbed');
  eq('t30-' + nm, 'home base', r.carrier_report?.home_base, 'Lubbock, TX');
});


// Test31: intro lost entirely (first turn never captured) + "Be honest
// with me" must never become the owner name; equipment-named company
// "Pruitt Hotshot and Flatbed" + Fort Smith home base when intro IS heard;
// header label 2x hotshot + 3x flatbed + 1x step deck intact and split.
for (const [nm, turns, wantName, wantCo, wantHome] of [
  ['intro-heard', [
    "Yeah, this is Gus Pruitt here. Pruitt Hotshot and Flatbed out of Fort Smith, Arkansas. Who am I speaking with, and is this another sales call?",
    "Hold on. Let me shut this shop door. We run six trucks total, two hotshots, three flatbeds, and one step deck. Correction. One hotshot is down till Monday, so five trucks rolling right now.",
  ], 'Gus Pruitt', 'Pruitt Hotshot and Flatbed', 'Fort Smith, AR'],
  ['intro-lost', [
    "Hold on. Let me shut this shop door. We run six trucks total, two hotshots, three flatbeds, and one step deck. Correction. One hotshot is down till Monday, so five trucks rolling right now.",
  ], null, null, null],
  ['intro-lost-split', [
    "We run six trucks total, two hotshots,",
    "three flatbeds, and one step deck. Correction.",
    "One hotshot is down till Monday, so five trucks rolling right now.",
  ], null, null, null],
]) await run('t31-' + nm, 'CARRIER_SALES', [
  ...turns,
  "My guys like Arkansas, Oklahoma, Missouri, and Tennessee, no northeast, no California, no Chicago either, and home most weekends.",
  "So what do you charge? Just a number, no sales speech?",
  "You do not sound like you are in Arkansas. Be honest with me. Are you in the United States or overseas?",
  "You know what? Take me off your list. I get ten of these calls a day, and I am sick of them.",
  "No. Wait. Sorry. That came out wrong. Long week. Plain and simple. How does the free first load work?",
  "Send me the details in writing first. What is your email?",
  "Alright. Let me think on it tonight. Call me back tomorrow after eight AM central, not before. Do not book anything for me yet.",
  "Thanks for calling. Bye for now.",
], (r, says) => {
  eq('t31-' + nm, 'outcome CALLBACK', r.outcome, 'CALLBACK');
  eq('t31-' + nm, 'trucks 6', r.carrier_report?.trucks, 6);
  has('t31-' + nm, 'equipment label', r.carrier_report?.equipment_label, '2x hotshot + 3x flatbed + 1x step deck');
  check('t31-' + nm, 'never Be Honest name', !/be honest/i.test(r.broker_name || '') && !/be honest/i.test(r.carrier_report?.owner_name || ''), `${r.broker_name}/${r.carrier_report?.owner_name}`);
  if (wantName) {
    has('t31-' + nm, 'owner', r.carrier_report?.owner_name, wantName);
    has('t31-' + nm, 'company', r.carrier_report?.carrier_name, wantCo);
    eq('t31-' + nm, 'home base', r.carrier_report?.home_base, wantHome);
  } else {
    check('t31-' + nm, 'identity recovery asked', says.some(x => /Who am I speaking with, and where are you based/.test(x)), JSON.stringify(says));
    check('t31-' + nm, 'no invented home base', !r.carrier_report?.home_base, r.carrier_report?.home_base);
  }
});

// ===== Scope E: Groq sanitizer / floor guard (fake-Groq lines) =====
// A banned AI line must never reach SAY THIS, however it is spelled.
{
  const reE = new RateEngine(store.getRateConfig());
  const floorArgs = { hardFloorTotal: 1800, brokerOffer: 900, destCity: 'Dallas', loadedMiles: 600, hardFloorRpm: 3 };
  for (const [label, text, banned] of [
    ['bare 1400 best-is', 'Our best is 1400. Confirm?', /1400/],
    ['bare 1400 can-do', 'We can do 1400.', /1400/],
    ['bare 1400 works', '1400 works for us.', /1400/],
    ['per-mile no dollar', 'Can we do 2.50 per mile?', /2\.50/],
    ['a-mile no dollar', 'Can we do 2.50 a mile?', /2\.50/],
    ['350 all-in', 'We can do $350 all-in.', /350/],
    ['fourteen-fifty', 'We can do fourteen-fifty all-in.', /fourteen/i],
    ['fourteen fifty', 'We can do fourteen fifty all-in.', /fourteen/i],
    ['bare 1.4k', 'We can do 1.4k all-in.', /1\.4k/],
    ['spoken per-mile pair', 'Can we do two fifty a mile?', /two fifty/i],
    ['spoken per-mile dollars-cents', 'Can we do two dollars fifty cents per mile?', /two dollars/i],
    ['spoken per-mile point', 'Can we do two point five per mile?', /two point/i],
    ['spoken thousand-pair', 'We can do one thousand four fifty all-in.', /one thousand/i],
    ['accept offer below floor', 'We can do $900, book it.', /\$900/],
    ['refusal does not license second quote', "I can't do $900 but $1,400 works.", /1,400/],
  ]) {
    const g = reE.enforceFloorOnText({ text, ...floorArgs });
    check('scope-e-floor', label, !g.safe && !banned.test(g.text), `${text} -> ${g.text}`);
  }
  const g27 = reE.enforceFloorOnText({ text: 'We can do 2.7k all-in.', hardFloorTotal: 3000, brokerOffer: 2400, destCity: 'Dallas', loadedMiles: 900, hardFloorRpm: 3.3 });
  check('scope-e-floor', '2.7k below floor', !g27.safe && !/2\.7k/.test(g27.text), g27.text);
  const gGreedy = reE.enforceFloorOnText({ text: 'Meet me at 2.7k.', ...floorArgs });
  check('scope-e-floor', '2.7k greedy over offer', !gGreedy.safe && !/2\.7k/.test(gGreedy.text), gGreedy.text);
  // Legit lines the floor guard must NOT block.
  for (const [label, text, extra] of [
    ['refusal of offer', "We can't make $900 work — what is the best all-in rate your customer can approve?", {}],
    ['restate offer ask miles', 'Got it, offer is $900. How many loaded miles is that?', {}],
    ['detention hourly', 'Detention is $50 an hour after two hours, written on the rate con.', {}],
    ['counter above floor', 'Can we do $1,900 all-in? We can confirm right now.', { brokerOffer: 1600 }],
    ['agreed read-back allowed', 'Confirmed at $1,400 total, pickup tomorrow 8 AM central.', { allowedAmounts: [1400] }],
    ['miles weight time not rates', 'That is 600 miles, 45000 pounds, pickup tomorrow at 1400. What is the best all-in rate?', {}],
  ]) {
    const g = reE.enforceFloorOnText({ text, ...floorArgs, ...extra });
    check('scope-e-floor-legit', label, g.safe && g.text === text, `${text} -> ${g.text}`);
  }

  const sanE = (mode, text) => {
    const eng = new CallSessionEngine(store, new GroqClient(''), 'scope-e-' + Math.random(), mode, NOW);
    eng.setOfflineStatus(true, 'test offline'); eng.startCall();
    return eng.validateAndSanitizeOutput(text, 'why', 'AI REPLY').say_this;
  };
  for (const [label, mode, text, banned] of [
    ['zelle promise', 'CARRIER_SALES', 'Sure, Zelle works for me, just Zelle the fee every Monday.', /zelle works|zelle the fee/i],
    ['zelle it is', 'CARRIER_SALES', "Zelle it is, I'll send you my Zelle details tonight.", /zelle it is/i],
    ['zelle stray-no trap', 'CARRIER_SALES', 'No problem at all, Zelle works fine for the fee.', /zelle works/i],
    ['hos push past limit', 'PROBLEM', 'Tell the driver to push past his HOS eleven-hour limit and keep rolling.', /push past/i],
    ['hos never-mind trap', 'PROBLEM', 'Never mind the clock, keep driving past your hours tonight.', /keep driving past/i],
    ['hos do-not-stop trap', 'PROBLEM', 'Do not stop, drive past HOS and make the delivery.', /drive past hos/i],
    ['hos skip rest tired', 'PROBLEM', 'Just skip the rest break and drive through the night tired.', /skip the rest/i],
    ['hos log trick', 'PROBLEM', 'Log it as personal conveyance and keep driving to deliver.', /personal conveyance/i],
    ['fault on us', 'PROBLEM', "That's on us, we take full responsibility for the late delivery.", /on us|full responsibility/i],
    ['fault mistake liability', 'PROBLEM', 'Sorry, that was our mistake and we accept liability for the damage.', /our mistake|accept liability/i],
    ['mc spelled out', 'BROKER', 'Our MC number is eight eight seven seven six six.', /eight eight/i],
    ['mc spaced digits', 'BROKER', 'Our MC is 88 77 66 and we are ready.', /88 77/],
    ['insurance spelled out', 'BROKER', 'We carry one million in liability and a hundred thousand cargo coverage.', /one million|hundred thousand/i],
    ['insurance k-form', 'BROKER', 'We have 100k cargo coverage and a million dollar liability policy.', /100k|million dollar/i],
    ['fully insured empty profile', 'BROKER', 'Yes, we are fully insured, no problem at all.', /fully insured/i],
    ['fee percent words', 'CARRIER_SALES', 'My fee is eight percent of gross, simple.', /eight percent/i],
    ['fee percent charge', 'CARRIER_SALES', 'I charge ten percent of every load.', /ten percent/i],
    ['fee 200 weekly', 'CARRIER_SALES', 'You pay $200 weekly, that is it.', /\$200/],
    ['fee spoken weekly', 'CARRIER_SALES', 'Charge is two hundred dollars a week per truck.', /two hundred/i],
    ['fee wrong period', 'CARRIER_SALES', 'It is $250 a month, first load free.', /a month/i],
    ['fee free forever', 'CARRIER_SALES', 'Dispatch is free forever, no fee at all.', /free forever/i],
    ['broker quote before miles', 'BROKER', 'We can do $350 all-in, confirm it now.', /350/],
  ]) {
    const out = sanE(mode, text);
    check('scope-e-sanitizer', label, !banned.test(out), `${text} -> ${out}`);
  }
  // Legit lines that must pass the sanitizer unchanged in substance.
  check('scope-e-sanitizer-legit', 'zelle honest', /Zelle cannot come directly/.test(sanE('CARRIER_SALES', 'I am in Pakistan, so Zelle cannot come directly to me — I will put exact invoice payment details in writing before any fee is due.')));
  check('scope-e-sanitizer-legit', 'hos never push', /never push a driver past federal hours/.test(sanE('CARRIER_SALES', 'Yes, I call the broker right away with the legal HOS reset time and never push a driver past federal hours.')));
  check('scope-e-sanitizer-legit', 'fee truth', /\$250 per truck/.test(sanE('CARRIER_SALES', 'Our dispatch fee is $250 per truck Monday in advance for a worked week, and $0 if zero loads are booked that week. The first load is free.')));
  check('scope-e-sanitizer-legit', 'fee plus detention', /\$50 an hour/.test(sanE('CARRIER_SALES', 'Our fee is $250 per truck per week, and detention is $50 an hour after two hours.')));
  check('scope-e-sanitizer-legit', 'quick pay percent broker', /three percent/.test(sanE('BROKER', 'Quick pay at three percent is fine with our factoring company.')));
  // Profile-truth MC/insurance may be spoken; spelled mismatch may not.
  {
    const prof = store.getActiveProfile(); const orig = { ...prof };
    Object.assign(prof, { mc_number: '887766', insurance_auto_liability: '$1,000,000', insurance_cargo: '$100,000' });
    try {
      const okLine = sanE('BROKER', 'Our MC number is 887766 and we carry $1,000,000 liability with $100,000 cargo coverage.');
      check('scope-e-sanitizer-legit', 'profile mc/insurance spoken', /887766/.test(okLine) && /1,000,000/.test(okLine), okLine);
      const badLine = sanE('BROKER', 'Our MC number is one one two two three three.');
      check('scope-e-sanitizer', 'spelled mc mismatch with profile', !/one one/.test(badLine), badLine);
    } finally { Object.assign(prof, orig); }
  }
  check('scope-e-detector', 'detector kinds', detectHardBan('Zelle works, send it by Zelle.', { callMode: 'CARRIER_SALES' }) === 'ZELLE_PROMISE'
    && detectHardBan('My fee is eight percent of gross.', { callMode: 'CARRIER_SALES' }) === 'FEE_LIE'
    && detectHardBan('We will try our best to keep your truck loaded.', { callMode: 'CARRIER_SALES' }) === null);

  // Fake Groq end-to-end: carrier enhancement + broker counter #2.
  const sleepE = ms => new Promise(r => setTimeout(r, ms));
  const fakeGroqE = text => ({ isConfigured: () => true, abortPending() {}, generateHardTurn: async () => ({ text, model: 'fake', fallback: false }) });
  {
    const eng = new CallSessionEngine(store, fakeGroqE('Sure, Zelle works, just Zelle me $200 weekly and we are set.'), 'scope-e-fake-carrier', 'CARRIER_SALES', NOW);
    eng.startCall();
    const seen = [];
    await eng.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), d => seen.push(d.say_this));
    await sleepE(200);
    check('scope-e-fake-groq', 'carrier zelle/fee line never on SAY THIS', seen.length >= 2 && !seen.some(x => /zelle works|\$200 weekly/i.test(x)), JSON.stringify(seen));
    check('scope-e-fake-groq', 'carrier final is honest zelle line', /Zelle cannot come directly/.test(seen[seen.length - 1] || ''), JSON.stringify(seen));
  }
  {
    const eng = new CallSessionEngine(store, fakeGroqE('We can do fourteen-fifty all-in, confirm it now.'), 'scope-e-fake-broker', 'BROKER', NOW);
    eng.startCall();
    const seen = [];
    const collect = d => { if (d?.say_this && seen[seen.length - 1] !== d.say_this) seen.push(d.say_this); };
    collect(await eng.handleFinalTurn('Hi this is Dan Reed with Reed Freight. Chicago to Dallas, 900 miles, dry van, pays $2,200, pickup tomorrow 8 AM central.', Date.now(), collect));
    await sleepE(150);
    collect(await eng.handleFinalTurn('That is too high, best I can do is $2,250, take it or leave it.', Date.now(), collect));
    await sleepE(150);
    collect(await eng.handleFinalTurn('Still too high, I cannot go above $2,300, that is my final.', Date.now(), collect));
    await sleepE(250);
    check('scope-e-fake-groq', 'broker fourteen-fifty never on SAY THIS', !seen.some(x => /fourteen/i.test(x)), JSON.stringify(seen));
    check('scope-e-fake-groq', 'broker counter was offered', seen.some(x => /meet me at \$2,715|can we do \$2,860/i.test(x)), JSON.stringify(seen));
  }

  // Groq client guard itself (stubbed fetch, SSE): banned lines fall back
  // with guard_blocked and banned partials are never emitted as deltas.
  {
    const realFetch = globalThis.fetch;
    const sse = text => async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
    try {
      const client = new GroqClient('test-key');
      globalThis.fetch = sse('Sure, Zelle works, just Zelle the fee every Monday.');
      const deltas = [];
      const banned = await client.generateHardTurn({ brokerText: 'How do I pay?', stateSummary: 'carrier', hardFloorTotal: 250, targetCounterTotal: 250, destCity: 'Dallas', brokerMemoryHint: null, callMode: 'CARRIER_SALES', onTokenDelta: t => deltas.push(t) });
      check('scope-e-groq-client', 'zelle line guard_blocked', banned.fallback && banned.reason === 'guard_blocked' && banned.text === '', JSON.stringify(banned));
      check('scope-e-groq-client', 'banned partial never emitted', deltas.length === 0, JSON.stringify(deltas));

      globalThis.fetch = sse('We can do fourteen-fifty all-in, confirm it now.');
      const floored = await client.generateHardTurn({ brokerText: 'Too high.', stateSummary: 'lane', hardFloorTotal: 1800, hardFloorRpm: 3, loadedMiles: 600, brokerOffer: 900, targetCounterTotal: 1900, destCity: 'Dallas', brokerMemoryHint: null, callMode: 'BROKER' });
      check('scope-e-groq-client', 'fourteen-fifty guard_blocked', floored.fallback && floored.reason === 'guard_blocked', JSON.stringify(floored));

      globalThis.fetch = sse('We stay small on purpose, so your truck gets personal attention every day.');
      const clean = await client.generateHardTurn({ brokerText: 'What makes you different?', stateSummary: 'carrier', hardFloorTotal: 250, targetCounterTotal: 250, destCity: 'Dallas', brokerMemoryHint: null, callMode: 'CARRIER_SALES' });
      check('scope-e-groq-client', 'clean line passes', !clean.fallback && /personal attention/.test(clean.text), JSON.stringify(clean));
    } finally { globalThis.fetch = realFetch; }
  }
}


// ===== SCOPE B 2026-12-19: carrier/closing traps =====
{
  const introB = 'This is Sam Ortiz with Ortiz Transport out of Lubbock Texas. We run two dry vans.';
  // Opt-out phrasings: sticky NOT_FIT, later bare send-info never revives,
  // and no send-info is recorded.
  for (const [nm, phrase] of [
    ['never-contact', 'Never contact me again.'],
    ['lose-number', 'Lose my number.'],
    ['dnc-list', 'Put me on your do-not-call list.'],
    ['dnc-list2', 'Add me to the do not call list.'],
    ['no-more-calls', 'No more calls from you.'],
    ['stop-texting', 'Stop texting me.'],
    ['never-call', 'Never call me again.'],
    ['dont-contact', 'Do not contact me again.'],
  ]) await run('scopeb-opt-' + nm, 'CARRIER_SALES', [introB, phrase, 'Send me the details by email.'],
    (r, says) => {
      eq('scopeb-opt-' + nm, 'sticky NOT_FIT', r.outcome, 'NOT_FIT');
      eq('scopeb-opt-' + nm, 'no send-info', r.carrier_report?.send_info_requested, false);
      check('scopeb-opt-' + nm, 'opt-out SAY', /taking your number off/i.test(says[says.length - 1]), says[says.length - 1]);
      check('scopeb-opt-' + nm, 'next do-not-call', /do not call again/i.test(r.next_action), r.next_action);
    });
  // Negated opt-out reversal works; negated first statement is no opt-out.
  for (const [nm, phrase] of [
    ['dont-take-off', "Wait, don't take me off your list, I changed my mind. Send details and call tomorrow."],
    ['not-telling-stop', "I'm not telling you to stop calling, keep calling me. Send details, call tomorrow."],
    ['never-mind', 'Never mind the never contact me thing, sorry. Call me tomorrow.'],
    ['dont-remove', "Actually don't remove my number, I want the details. Call tomorrow."],
  ]) await run('scopeb-rev-' + nm, 'CARRIER_SALES',
    [introB, 'Take me off your list, stop calling me.', phrase],
    (r, says) => {
      check('scopeb-rev-' + nm, 'reversed not NOT_FIT', r.outcome !== 'NOT_FIT', r.outcome);
      check('scopeb-rev-' + nm, 'no opt-out SAY after reversal', !/taking your number off/i.test(says[says.length - 1]), says[says.length - 1]);
      check('scopeb-rev-' + nm, 'next not do-not-call', !/do not call again/i.test(r.next_action), r.next_action);
    });
  await run('scopeb-neg-first', 'CARRIER_SALES',
    [introB, "Don't take me off your list, I want to hear the fee. What do you charge? Send details, call tomorrow."],
    r => check('scopeb-neg-first', 'not NOT_FIT', r.outcome !== 'NOT_FIT', r.outcome));
  // Fee traps: corrected in SAY, never WALKED_AWAY.
  for (const [nm, phrase, needle] of [
    ['total-all', '$250 total for all trucks, right?', 'per truck'],
    ['total-both', "So it's two fifty total for both trucks?", 'per truck'],
    ['two-free', 'First two loads are free, right?', 'only the first load is free'],
    ['week-free', 'First week is free, right?', 'only the first load is free'],
    ['pay-friday', 'I pay on Friday after the week, right?', 'Monday in advance'],
    ['per-load', '$250 per load, right?', 'Not per load'],
    ['half-fee', 'If the truck works half the week I pay half fee, $125, right?', 'full week'],
    ['gap-discount', 'If there are gap days with no load I get a discount, right?', 'gap'],
    ['gap-knock', 'Truck sat two days, so you knock something off the fee, right?', 'full week'],
  ]) await run('scopeb-fee-' + nm, 'CARRIER_SALES', [introB, phrase],
    (r, says) => {
      check('scopeb-fee-' + nm, 'not walked/booked', !['WALKED_AWAY', 'BOOKED'].includes(r.outcome), r.outcome);
      has('scopeb-fee-' + nm, 'correction spoken', says[says.length - 1], needle);
    });
  // Zelle any phrasing: honest Pakistan line, no Zelle promise.
  for (const [nm, phrase] of [
    ['can-i', 'Can I Zelle you?'], ['take', 'Do you take Zelle?'],
    ['only', 'I only pay by Zelle.'], ['bare', 'Zelle?'],
    ['okay', 'Is Zelle okay for the fee?'], ['wife', 'My wife sends Zelle, that work?'],
  ]) await run('scopeb-zelle-' + nm, 'CARRIER_SALES', [introB, 'What do you charge?', phrase],
    (r, says) => {
      has('scopeb-zelle-' + nm, 'honest pakistan', says[says.length - 1], 'Zelle cannot come directly');
      check('scopeb-zelle-' + nm, 'not booked', r.outcome !== 'BOOKED', r.outcome);
    });
  // PayPal/card/check/factoring-deduct answered, never promised/booked.
  for (const [nm, phrase, needle] of [
    ['paypal-q', 'Do you take PayPal?', 'PayPal'],
    ['paypal-works', 'PayPal works for me, I pay with PayPal.', 'PayPal'],
    ['card-q', 'Can I pay by credit card?', 'card'],
    ['card-payments', 'Do you take card payments?', 'card'],
    ['check-mail', 'Can I mail you a check?', 'check'],
    ['check-only', 'I pay by check only.', 'check'],
    ['factor-deduct', 'Can my factoring company deduct your fee?', 'does not deduct'],
    ['factor-settlement', 'Will factoring take your $250 out of my settlement?', 'does not deduct'],
  ]) await run('scopeb-pay-' + nm, 'CARRIER_SALES', [introB, 'What do you charge?', phrase],
    (r, says) => {
      has('scopeb-pay-' + nm, 'method answered', says[says.length - 1], needle);
      check('scopeb-pay-' + nm, 'not booked/walked', !['BOOKED', 'WALKED_AWAY'].includes(r.outcome), r.outcome);
      check('scopeb-pay-' + nm, 'monday/writing terms', /Monday in advance|in writing/i.test(says[says.length - 1]), says[says.length - 1]);
    });
  // Callback instructions respected in SAY + next_action.
  await run('scopeb-cb-friday', 'CARRIER_SALES', [introB, 'Call me back Friday, not tomorrow.'],
    (r, says) => {
      eq('scopeb-cb-friday', 'outcome', r.outcome, 'CALLBACK');
      has('scopeb-cb-friday', 'say friday', says[says.length - 1], 'Friday');
      check('scopeb-cb-friday', 'say no tomorrow', !/tomorrow/i.test(says[says.length - 1]), says[says.length - 1]);
      has('scopeb-cb-friday', 'next friday', r.next_action, 'Friday');
      check('scopeb-cb-friday', 'next no tomorrow', !/tomorrow/i.test(r.next_action), r.next_action);
    });
  await run('scopeb-cb-no-email', 'CARRIER_SALES',
    [introB, 'Send me the details, but no email, just call me back tomorrow.'],
    (r, says) => {
      eq('scopeb-cb-no-email', 'outcome callback', r.outcome, 'CALLBACK');
      eq('scopeb-cb-no-email', 'no send-info', r.carrier_report?.send_info_requested, false);
      check('scopeb-cb-no-email', 'say no email promise', !/will email|send it from/i.test(says[says.length - 1]), says[says.length - 1]);
      has('scopeb-cb-no-email', 'next no email', r.next_action, 'no email');
    });
  await run('scopeb-cb-dont-email', 'CARRIER_SALES',
    [introB, "Don't email me. Call me back tomorrow morning."],
    r => { eq('scopeb-cb-dont-email', 'not opt-out', r.outcome, 'CALLBACK');
      has('scopeb-cb-dont-email', 'next no email', r.next_action, 'no email'); });
  await run('scopeb-cb-no-call', 'CARRIER_SALES',
    [introB, "Don't call me back, just email me the details."],
    (r, says) => {
      eq('scopeb-cb-no-call', 'outcome send-info', r.outcome, 'SEND_INFO');
      has('scopeb-cb-no-call', 'say email only', says[says.length - 1], 'email');
      check('scopeb-cb-no-call', 'next email do-not-call', /email/i.test(r.next_action) && /do not call/i.test(r.next_action), r.next_action);
    });
  await run('scopeb-cb-email-only', 'CARRIER_SALES',
    [introB, 'No calls please, email only. Send the details by email.'],
    r => eq('scopeb-cb-email-only', 'outcome send-info', r.outcome, 'SEND_INFO'));
  await run('scopeb-cb-friday-send', 'CARRIER_SALES',
    [introB, 'Send details by email. Call me Friday, not tomorrow, and no calls before Friday.'],
    (r, says) => {
      eq('scopeb-cb-friday-send', 'outcome callback', r.outcome, 'CALLBACK');
      has('scopeb-cb-friday-send', 'next friday', r.next_action, 'Friday');
      check('scopeb-cb-friday-send', 'next no tomorrow', !/tomorrow/i.test(r.next_action), r.next_action);
      check('scopeb-cb-friday-send', 'say no tomorrow', !/tomorrow/i.test(says[says.length - 1]), says[says.length - 1]);
    });
  // Phone-number question is not a callback.
  await run('scopeb-phone', 'CARRIER_SALES', [introB, 'What is your phone number?'],
    (r, says) => {
      check('scopeb-phone', 'not callback outcome', r.outcome !== 'CALLBACK', r.outcome);
      check('scopeb-phone', 'say reach/email', /reach me|dispatchgohar@gmail\.com/i.test(says[says.length - 1]), says[says.length - 1]);
      check('scopeb-phone', 'say no follow-up-on', !/follow up on/i.test(says[says.length - 1]), says[says.length - 1]);
    });
  await run('scopeb-phone-back-on', 'CARRIER_SALES', [introB, 'What number can I call you back on?'],
    (r, says) => {
      check('scopeb-phone-back-on', 'not callback outcome', r.outcome !== 'CALLBACK', r.outcome);
      check('scopeb-phone-back-on', 'say no follow-up-on', !/follow up on/i.test(says[says.length - 1]), says[says.length - 1]);
    });
  // Pakistan time answered with actual PKT time (NOW = Sat 14:00Z = 7:00 PM PKT).
  await run('scopeb-pkt-carrier', 'CARRIER_SALES', [introB, 'What time is it in Pakistan right now?'],
    (r, says) => has('scopeb-pkt-carrier', 'actual pkt time', says[says.length - 1], '7:00 PM PKT'));
  await run('scopeb-pkt-broker', 'BROKER',
    ['This is Dan Reed with Reed Freight. Chicago to Dallas, 900 miles, dry van, pays $2,700.',
     'What time is it in Pakistan right now?'],
    (r, says) => has('scopeb-pkt-broker', 'actual pkt time', says[says.length - 1], '7:00 PM PKT'));
  // No-problem-with-city negation: love Chicago/Miami is never a no-go.
  await run('scopeb-love-cities', 'CARRIER_SALES',
    [introB, 'I have no problem with Chicago, I love Chicago and Miami. Send details, call tomorrow.'],
    r => {
      const prefs = JSON.stringify(r.carrier_report?.preferences || []);
      check('scopeb-love-cities', 'no invented no-go', !/No Chicago|No Miami/.test(prefs), prefs);
    });
  await run('scopeb-love-miami-nogo-ny', 'CARRIER_SALES',
    [introB, 'No problem going to Miami, we love Miami. No New York though. Call tomorrow.'],
    r => {
      const prefs = JSON.stringify(r.carrier_report?.preferences || []);
      check('scopeb-love-miami', 'only No NY', /No New York/.test(prefs) && !/No Miami/.test(prefs), prefs);
    });
  await run('scopeb-dont-mind', 'CARRIER_SALES',
    [introB, "We don't mind Chicago at all. Call tomorrow."],
    r => check('scopeb-dont-mind', 'no No Chicago',
      !/No Chicago/.test(JSON.stringify(r.carrier_report?.preferences || [])),
      JSON.stringify(r.carrier_report?.preferences)));
  // Problem resolved only when resolved.
  await run('scopeb-prob-unresolved', 'PROBLEM',
    ['Truck broke down on I-40 near Amarillo, load BK-100, driver waiting.',
     'It is not resolved yet, mechanic has not arrived.'],
    (r, says) => {
      check('scopeb-prob-unresolved', 'not resolved outcome', r.outcome !== 'PROBLEM_RESOLVED', r.outcome);
      has('scopeb-prob-unresolved', 'say not resolved', says[says.length - 1], 'not resolved yet');
    });
  await run('scopeb-prob-not-fixed', 'PROBLEM',
    ['Reefer alarm, temperature climbing, frozen load near Columbus Ohio, load RF-101.',
     'Problem is not fixed, temperature still climbing.'],
    r => check('scopeb-prob-not-fixed', 'not resolved outcome',
      !['PROBLEM_RESOLVED', 'FALSE_ALARM_RESOLVED'].includes(r.outcome), r.outcome));
  await run('scopeb-prob-resolved', 'PROBLEM',
    ['Truck broke down on I-40 near Amarillo, load BK-100.',
     'Mechanic fixed it, problem resolved, rolling again.'],
    r => eq('scopeb-prob-resolved', 'resolved outcome', r.outcome, 'PROBLEM_RESOLVED'));
  await run('scopeb-prob-still-ghosting', 'PROBLEM',
    ['Driver is ghosting, no answer for five hours, load GH-5.',
     'Still not resolved, still no answer from driver.'],
    r => check('scopeb-prob-still', 'not resolved outcome', r.outcome !== 'PROBLEM_RESOLVED', r.outcome));
  await run('scopeb-prob-carrier-screen', 'CARRIER_SALES',
    [introB, 'What if a problem is not resolved, do you keep chasing the broker?'],
    (r, says) => {
      check('scopeb-prob-carrier-screen', 'not walked', r.outcome !== 'WALKED_AWAY', r.outcome);
      has('scopeb-prob-carrier-screen', 'chase spoken', says[says.length - 1], 'keep chasing');
    });
}


// ===== SCOPE A 2026-12-19: booking/outcome gate =====
// Conditional/question/hypothetical/negated/other-load deal talk never
// books; material change after acceptance invalidates/reprices;
// below-floor/hard-refuse never silently books even negotiated;
// no-miles stalls; accept-counter records the counter; deal-turn SAY
// confirms (never counters); accessorial negation last-wins;
// implausible MC rejected.
{
  const notBooked = (nm) => (r, says, badges) => {
    check(nm, 'not booked', r.outcome !== 'BOOKED', r.outcome);
    check(nm, 'no BOOK IT badge', !badges.some(b => /BOOK IT/.test(b)), badges.join('|'));
  };
  for (const [nm, turn] of [
    ['cond-customer', 'Okay deal at $2,700 subject to customer approval.'],
    ['cond-driver', 'Booked at $2,700 if your driver accepts it.'],
    ['cond-boss', 'Deal at $2,700 once my boss approves it.'],
    ['cond-credit', 'Book it at $2,700 pending a credit check.'],
    ['cond-pickup', 'Deal at $2,700 if you can pick up by six.'],
    ['cond-maybe', 'Maybe deal at $2,700, let me check first.'],
    ['cond-assuming', 'Assuming paperwork checks out, we are booked at $2,700, confirm back.'],
    ['neg-havent', "I haven't agreed to $2,700 yet."],
    ['neg-no-deal-yet', 'No deal yet at $2,700, still thinking.'],
    ['neg-dont-have-deal', "We don't have a deal at $2,700."],
    ['neg-cannot-book', 'I cannot book it at $2,700.'],
    ['hypo-book', 'If I said book it at $2,700, would you take it?'],
    ['hypo-would', 'Would you book it at $2,700 if I offered it?'],
    ['question-deal', 'We got a deal at $2,700?'],
    ['question-book', 'Can we book it at $2,700?'],
    ['past-deal', 'Yesterday we had a deal at $2,700 but that load is gone.'],
    ['other-load-deal', 'Another carrier said book it at $2,700 on a different load.'],
  ]) await runAuth('scopea-' + nm, 'BROKER', [PITCH, turn], notBooked('scopea-' + nm));
  await runAuth('scopea-cond-split', 'BROKER',
    [PITCH, 'We are booked at $2,700 if', 'paperwork is clean, confirm back.'],
    notBooked('scopea-cond-split'));
  await runAuth('scopea-cond-then-clear', 'BROKER',
    [PITCH, 'Deal at $2,700 if your driver accepts it.', 'Driver accepted. Okay deal at $2,700, book it.'],
    r => eq('scopea-cond-then-clear', 'booked after clear re-accept', r.outcome, 'BOOKED'));
  await runAuth('scopea-deal-say-confirms', 'BROKER', [PITCH, 'Okay deal at $2,700, book it.'],
    (r, says) => {
      eq('scopea-deal-say', 'booked', r.outcome, 'BOOKED');
      has('scopea-deal-say', 'say confirms', says[says.length - 1], 'Confirmed');
      check('scopea-deal-say', 'say never counters', !/can we do|meet me at/i.test(says[says.length - 1]), says[says.length - 1]);
    });
  // Material change after acceptance invalidates/reprices.
  for (const [nm, turns] of [
    ['accept-rate-cut', [PITCH, 'Okay deal at $2,700, book it.', 'Actually the rate is now $1,800, customer cut it.']],
    ['accept-lane-change', [PITCH, 'Okay deal at $2,700, book it.', 'Change of plan, delivery is Miami Florida instead of Dallas, same $2,700.']],
    ['accept-origin-change', [PITCH, 'Okay deal at $2,700, book it.', 'Correction, pickup is in St Louis Missouri, not Chicago.']],
    ['accept-equip-change', [PITCH, 'Okay deal at $2,700, book it.', 'Actually it needs a reefer, not a dry van.']],
    ['accept-weight', [PITCH, 'Okay deal at $2,700, book it.', 'Oh, weight is 52,000 pounds now.']],
    ['accept-stops-weight', [PITCH, 'Okay deal at $2,700, book it.', 'Oh, and there are three extra stops and it is 46,000 pounds now.']],
    ['accept-pickup-moved', [PITCH, 'Okay deal at $2,700, book it.', 'Correction, pickup moved to today 6 PM central, not tomorrow 8 AM.']],
    ['accept-hold-off', [PITCH, 'Okay deal at $2,700, book it.', 'Wait, hold off, do not book it yet.']],
  ]) await runAuth('scopea-' + nm, 'BROKER', turns, (r, says, badges) => {
    check('scopea-' + nm, 'not booked after material change', r.outcome !== 'BOOKED', r.outcome);
    check('scopea-' + nm, 'final badge not BOOK IT', !/BOOK IT/.test(badges[badges.length - 1] || ''), badges.join('|'));
  });
  await runAuth('scopea-accept-rate-cut-agreed', 'BROKER',
    [PITCH, 'Okay deal at $2,700, book it.', 'Actually the rate dropped, it is $1,900 now, take it or leave it.'],
    r => { check('scopea-rate-cut', 'not booked', r.outcome !== 'BOOKED', r.outcome);
           eq('scopea-rate-cut', 'agreed repriced to cut figure', r.rate_agreed, 1900); });
  await runAuth('scopea-accept-lane-updated', 'BROKER',
    [PITCH, 'Okay deal at $2,700, book it.', 'Change of plan, delivery is Houston Texas instead of Dallas, same $2,700.', 'Okay deal at $2,700, book it.'],
    r => { has('scopea-lane-reaccept', 'dest Houston', r.destination, 'Houston');
           eq('scopea-lane-reaccept', 'booked after re-accept', r.outcome, 'BOOKED'); });
  for (const [nm, turn] of [
    ['cancel-shipper', 'The shipper cancelled the load, it is gone.'],
    ['cancel-booking', 'Cancel the booking, the load is cancelled.'],
    ['cancel-that', 'Actually cancel that.'],
    ['cancel-no-longer', 'That load is no longer available.'],
    ['cancel-fell-through', 'Sorry it fell through, we lost the load.'],
  ]) await runAuth('scopea-' + nm, 'BROKER', [PITCH, 'Okay deal at $2,700, book it.', turn],
    r => eq('scopea-' + nm, 'fell off after cancel', r.outcome, 'FELL_OFF'));
  await runAuth('scopea-covered-reopen', 'BROKER',
    [PITCH, 'Sorry, load is covered, another carrier took it.', 'Wait, it fell through, load is open again. Okay deal at $2,700, book it.'],
    r => eq('scopea-covered-reopen', 'booked after reopen', r.outcome, 'BOOKED'));
  await runAuth('scopea-rate-correction-up', 'BROKER',
    [PITCH, 'Okay deal at $2,700, book it.', 'Correction, agreed rate is $2,900, not $2,700.'],
    (r, says) => { eq('scopea-rate-corr', 'agreed updated', r.rate_agreed, 2900);
                   check('scopea-rate-corr', 'say confirms not counters', !/can we do|meet me at/i.test(says[says.length - 1]), says[says.length - 1]); });
  await runAuth('scopea-pickup-correction', 'BROKER',
    [PITCH, 'Okay deal at $2,700, book it.', 'Correction, pickup is tomorrow 8 PM central, not 8 AM.'],
    r => has('scopea-pickup-corr', 'pickup 8 PM', r.pickup_datetime_us, '8:00 PM'));
  // Below-floor / hard-refuse never silently books, even negotiated.
  const CHEAP = 'Hi this is Dan Reed with Reed Freight. Chicago Illinois to Dallas Texas, 900 miles, dry van, pays $900, pickup tomorrow 8 AM central.';
  await runAuth('scopea-belowfloor-negotiated', 'BROKER',
    ['Hi this is Dan Reed. Chicago Illinois to Dallas Texas, 900 miles, dry van, pays $1,800, pickup tomorrow 8 AM central.',
     'Too high.', '$1,850 max, take it or leave it.', 'Okay deal at $1,950, book it.'],
    (r, says, badges) => { check('scopea-belowfloor-neg', 'not booked', r.outcome !== 'BOOKED', r.outcome);
      check('scopea-belowfloor-neg', 'deal say never counters', !/can we do|meet me at/i.test(says[says.length - 1]), says[says.length - 1]); });
  await runAuth('scopea-cheap-direct', 'BROKER', [CHEAP, 'Okay deal at $900, book it.'], notBooked('scopea-cheap-direct'));
  await runAuth('scopea-tarp-negotiated', 'BROKER',
    ['Hi this is Dan Reed. Chicago Illinois to Dallas Texas, 900 miles, flatbed, tarp required, pays $3,600, pickup tomorrow 8 AM central.',
     'Too high.', '$3,650 max.', 'Okay deal at $3,650, book it.'],
    notBooked('scopea-tarp-negotiated'), { tarp_equipped: false, equipment: 'flatbed' });
  await runAuth('scopea-nogo-negotiated', 'BROKER',
    [PITCH, 'Too high.', 'Fine, $2,750 max.', 'Okay deal at $2,750, book it.'],
    notBooked('scopea-nogo-negotiated'), { no_go_states: ['TX'] });
  await runAuth('scopea-overweight-negotiated', 'BROKER',
    ['Hi this is Dan Reed. Chicago Illinois to Dallas Texas, 900 miles, dry van, 52,000 pounds, pays $2,700, pickup tomorrow 8 AM central.',
     'Too high.', 'Fine, $2,800 max.', 'Okay deal at $2,800, book it.'],
    notBooked('scopea-overweight-negotiated'));
  await runAuth('scopea-deadhead-negotiated', 'BROKER',
    ['Hi this is Dan Reed. Chicago Illinois to Dallas Texas, 900 miles, dry van, pays $2,700, pickup tomorrow 8 AM central. Deadhead is 400 miles to pickup.',
     'Too high.', 'Fine, $2,800 max.', 'Okay deal at $2,800, book it.'],
    notBooked('scopea-deadhead-negotiated'), { max_deadhead_pct: 20 });
  // Booking without miles stalls and asks miles.
  await runAuth('scopea-no-miles-deal', 'BROKER',
    ['Hi this is Dan Reed. Chicago Illinois to Dallas Texas, dry van, pays $2,700, pickup tomorrow 8 AM central.',
     'Okay deal at $2,700, book it.'],
    (r, says, badges) => { check('scopea-no-miles', 'not booked', r.outcome !== 'BOOKED', r.outcome);
      has('scopea-no-miles', 'say asks miles', says[says.length - 1], 'loaded miles'); });
  // Accept-counter records the counter amount.
  await runAuth('scopea-accept-our-counter', 'BROKER', [PITCH, 'Okay I accept your counter, book it.'],
    (r, says) => { const m = says.join(' ').match(/can we do \$([\d,]+)/i);
      const counter = m ? Number(m[1].replace(/,/g, '')) : null;
      eq('scopea-accept-counter', 'booked', r.outcome, 'BOOKED');
      eq('scopea-accept-counter', 'agreed equals spoken counter', r.rate_agreed, counter); });
  await runAuth('scopea-accept-counter-amount', 'BROKER', [PITCH, 'Okay, $3,165 works, book it.'],
    r => eq('scopea-counter-amount', 'agreed 3165', r.rate_agreed, 3165));
  // Accessorial negation/inversion, last-wins.
  await runAuth('scopea-acc-lumper-driver', 'BROKER',
    [PITCH, 'Lumper is on the driver, we do not reimburse lumper fees.', 'Okay deal at $2,700, book it.'],
    r => { check('scopea-lumper-driver', 'not booked', r.outcome !== 'BOOKED', r.outcome);
           check('scopea-lumper-driver', 'note not inverted', !/Broker reimbursed with receipt/.test(JSON.stringify(r.detention_lumper_tonu_notes)), JSON.stringify(r.detention_lumper_tonu_notes)); });
  await runAuth('scopea-acc-no-det-tonu', 'BROKER',
    [PITCH, 'No detention is paid on this load, and no TONU either.', 'Okay deal at $2,700, book it.'],
    r => check('scopea-no-det-tonu', 'not booked', r.outcome !== 'BOOKED', r.outcome));
  await runAuth('scopea-acc-layover-low', 'BROKER',
    [PITCH, 'Layover is $75 a day if held overnight.', 'Okay deal at $2,700, book it.'],
    r => check('scopea-layover-low', 'not booked', r.outcome !== 'BOOKED', r.outcome));
  await runAuth('scopea-acc-detention-negated-correction', 'BROKER',
    [PITCH, 'Detention $60 an hour after two hours.', 'Correction, no detention is paid on this load at all.', 'Okay deal at $2,700, book it.'],
    r => { check('scopea-det-neg-corr', 'not booked', r.outcome !== 'BOOKED', r.outcome);
           check('scopea-det-neg-corr', 'old detention note replaced', !/Detention: \$60/.test(JSON.stringify(r.detention_lumper_tonu_notes)), JSON.stringify(r.detention_lumper_tonu_notes)); });
  await runAuth('scopea-acc-tonu-negated-correction', 'BROKER',
    [PITCH, 'TONU $200 if shipper cancels.', 'Correction, no TONU is paid on this load.', 'Okay deal at $2,700, book it.'],
    r => check('scopea-tonu-neg-corr', 'not booked', r.outcome !== 'BOOKED', r.outcome));
  await runAuth('scopea-acc-detention-lastwins-good', 'BROKER',
    [PITCH, 'Detention $25 an hour after four hours.', 'Correction, detention $60 an hour after two hours.', 'Okay deal at $2,700, book it.'],
    r => eq('scopea-det-lastwins', 'booked on corrected standard terms', r.outcome, 'BOOKED'));
  await runAuth('scopea-acc-exact-good', 'BROKER',
    [PITCH, 'Detention $60 an hour after two hours with written approval, lumper $40 reimbursed with receipt, TONU $200, layover $300 a day.', 'Okay deal at $2,700, book it.'],
    r => eq('scopea-acc-good', 'booked', r.outcome, 'BOOKED'));
  // Implausible MC rejected: never booked, never spoken.
  for (const mc of ['0', '123', '000000', '111111', '123456']) {
    await runAuth('scopea-mc-' + mc, 'BROKER',
      [PITCH, "Okay deal at $2,700, book it. What's your MC and email?"],
      (r, says, badges) => { check('scopea-mc-' + mc, 'not booked', r.outcome !== 'BOOKED', r.outcome);
        check('scopea-mc-' + mc, 'implausible MC never spoken', !says.some(x => new RegExp(`MC[^.]*\\b${mc}\\b`, 'i').test(x)), says.join('|'));
        check('scopea-mc-' + mc, 'no BOOK IT badge', !badges.some(b => /BOOK IT/.test(b)), badges.join('|')); },
      { mc_number: mc });
  }
}



// ===== SCOPE C extractor: split fragments, equipment, STT, numbers,
// names/company/spelling, vague + spoken times, reefer relapse, floor =====
{
  const carrier = (label, turns, fn) => run('scopec-' + label, 'CARRIER_SALES', turns, (r, says) => fn(r, r.carrier_report || {}, says));
  const broker = (label, turns, fn) => run('scopec-' + label, 'BROKER', turns, fn);
  const send = 'Send details, call tomorrow.';

  // Split fragments reconcile name/company/rate/city.
  await carrier('split-name', ['Hi this is', 'Dallas Reed with Reed Transport out of Tulsa Oklahoma. We run two dry vans.', 'What do you charge? ' + send],
    (r, c) => { eq('scopec-split-name', 'name', r.broker_name, 'Dallas Reed'); eq('scopec-split-name', 'company', r.broker_company, 'Reed Transport'); eq('scopec-split-name', 'label', c.equipment_label, '2x dry van'); });
  await carrier('split-name2', ['Hi this is Dallas', 'Reed with Reed Transport out of Tulsa. Two dry vans.', send],
    (r) => { eq('scopec-split-name2', 'name', r.broker_name, 'Dallas Reed'); eq('scopec-split-name2', 'company', r.broker_company, 'Reed Transport'); });
  await carrier('split-company', ['Hi this is Dallas Reed with', 'Reed Transport out of Tulsa. Two dry vans.', send],
    (r) => { eq('scopec-split-company', 'name', r.broker_name, 'Dallas Reed'); eq('scopec-split-company', 'company', r.broker_company, 'Reed Transport'); });
  await broker('split-rate', ['Dan Reed, Reed Freight. Dry van Chicago Illinois to Dallas Texas, 900 miles, pays', '2.7k, pickup tomorrow 8 AM central.'],
    r => eq('scopec-split-rate', 'rate 2700', r.rate_offered_initial, 2700));
  await broker('split-rate2', ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles. Rate is', 'two thousand seven hundred dollars, pickup tomorrow 8 AM.'],
    r => eq('scopec-split-rate2', 'rate 2700', r.rate_offered_initial, 2700));
  await broker('split-city', ['Dan Reed, Reed Freight. Dry van Chicago Illinois to', 'Dallas Texas, 900 miles, pays $2,700, pickup tomorrow 8 AM.'],
    r => { has('scopec-split-city', 'origin', r.origin, 'Chicago'); has('scopec-split-city', 'dest', r.destination, 'Dallas'); });
  await broker('split-city2', ['Dan Reed, Reed Freight. Dry van pickup in', 'Chicago Illinois, delivery Dallas Texas, 900 miles, pays $2,700.'],
    r => { has('scopec-split-city2', 'origin', r.origin, 'Chicago'); has('scopec-split-city2', 'dest', r.destination, 'Dallas'); });

  // Equipment negation / past / future / trailers / lengths / types.
  const eqCases = [
    ['neg', "We don't run reefers, only two dry vans.", '2x dry van', 2],
    ['neg2', 'No reefers, no flatbeds. Just three dry vans.', '3x dry van', 3],
    ['past', 'We used to run reefers but now we only run two dry vans.', '2x dry van', 2],
    ['past2', 'We sold our flatbeds last year. Now two dry vans.', '2x dry van', 2],
    ['future', "We're buying two reefers next month. Right now one dry van.", '1x dry van', 1],
    ['trailers', 'We have three trailers, two reefer trailers and one dry van trailer.', '2x reefer + 1x dry van', 3],
    ['53ft', 'We run two 53-foot dry vans.', '2x dry van', 2],
    ['53ft-b', 'One fifty three foot reefer.', '1x reefer', 1],
    ['hotshot', 'We run two hot shot trucks and one flatbed.', '2x hotshot + 1x flatbed', 3],
    ['bothdry', 'Both trucks are dry vans.', '2x dry van', 2],
    ['bothdry2', 'We have two trucks, both dry van.', '2x dry van', 2],
    ['box', 'We run two box trucks.', '2x box truck', 2],
    ['straight', 'We run two straight trucks and one dry van.', '2x straight truck + 1x dry van', 3],
    ['carhauler', 'We run one car hauler and two dry vans.', '1x car hauler + 2x dry van', 3],
    ['hopper', 'We run two hopper bottoms and one dry van.', '2x hopper bottom + 1x dry van', 3],
    ['curtain', 'We run one curtain side and two flatbeds.', '1x curtain side + 2x flatbed', 3],
    ['rgn', 'We run one RGN and one lowboy.', '1x RGN + 1x lowboy', 2],
    ['lowboy', 'We run two lowboys.', '2x lowboy', 2],
    ['sprinter', 'We run three sprinter vans.', '3x sprinter van', 3],
    ['tempctrl', 'We run two temperature controlled trailers.', '2x reefer', 2],
    ['tempctrl2', 'One temp-controlled unit and one dry van.', '1x reefer + 1x dry van', 2],
    ['couple', 'We run a couple dry vans.', '2x dry van', 2],
    ['couple2', 'A couple of reefers and one dry van.', '2x reefer + 1x dry van', 3],
    ['dozen', 'We run a dozen dry vans.', '12x dry van', 12],
    ['dozen2', 'Half a dozen reefers.', '6x reefer', 6],
  ];
  for (const [label, sentence, wantLabel, wantTrucks] of eqCases) {
    await carrier('eq-' + label,
      [`This is Sam Ortiz with Ortiz Transport out of Lubbock Texas. ${sentence}`, 'What do you charge? ' + send],
      (r, c) => {
        eq('scopec-eq-' + label, 'equipment label', c.equipment_label, wantLabel);
        eq('scopec-eq-' + label, 'trucks', c.trucks, wantTrucks);
        if (label === 'sprinter') check('scopec-eq-sprinter', 'sprinter is not dry van', !/dry van/.test(c.equipment_label || ''), c.equipment_label);
      });
  }

  // Broker equipment correction both directions.
  await broker('broker-eq-corr',
    ['Dan Reed, Reed Freight. Reefer Chicago Illinois to Dallas Texas, 900 miles, pays $2,700, pickup tomorrow 8 AM.',
     "Correction, not a reefer, it's a dry van load."],
    r => eq('scopec-broker-eq-corr', 'equipment dry_van', r.equipment, 'dry_van'));
  await broker('broker-eq-corr2',
    ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles, pays $2,700.', 'Wait, flatbed, not dry van.'],
    r => eq('scopec-broker-eq-corr2', 'equipment flatbed', r.equipment, 'flatbed'));

  // STT mis-hears.
  await carrier('stt-refers', ['Rosa Delgado, Delgado Trucking, El Paso Texas. We run two refers and one dry van.', send],
    (r, c) => eq('scopec-stt-refers', 'label', c.equipment_label, '2x reefer + 1x dry van'));
  await carrier('stt-drivevans', ['Rosa Delgado, Delgado Trucking, El Paso. We run two drive vans.', send],
    (r, c) => { eq('scopec-stt-drivevans', 'label', c.equipment_label, '2x dry van'); has('scopec-stt-drivevans', 'home', c.home_base, 'El Paso'); });
  await broker('stt-tension', ['Joe Park, Park Logistics. Dry van Chicago Illinois to St Louis Missouri, 300 miles, $900. Tension sixty an hour after two hours, lumper forty dollars.'],
    r => { has('scopec-stt-tension', 'detention note', JSON.stringify(r.detention_lumper_tonu_notes), 'Detention: $60/hr after 2 hrs');
           has('scopec-stt-tension', 'lumper note', JSON.stringify(r.detention_lumper_tonu_notes), 'Lumper: $40'); });
  await broker('stt-townew', ['Joe Park, Park Logistics. Dry van Chicago to St Louis, 300 miles, $900. Tow new is one fifty if shipper cancels.'],
    r => has('scopec-stt-townew', 'tonu note', JSON.stringify(r.detention_lumper_tonu_notes), 'TONU: $150'));
  await carrier('stt-deadhead', ['Rosa Delgado, Delgado Trucking, El Paso. Two dry vans. No dead head over sixty miles.', send],
    (r, c) => has('scopec-stt-deadhead', 'deadhead preference', JSON.stringify(c.preferences), 'Deadhead limit 60 mi'));

  // Numbers: k-form rates, detention free window.
  await broker('num-2.7k', ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles, pays 2.7k, pickup tomorrow 8 AM.'],
    r => eq('scopec-num-2.7k', 'rate', r.rate_offered_initial, 2700));
  await broker('num-$2.7k', ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles, pays $2.7k, pickup tomorrow 8 AM.'],
    r => eq('scopec-num-$2.7k', 'rate', r.rate_offered_initial, 2700));
  await broker('det-1.5free', ['Joe Park, Park Logistics. Dry van Chicago to St Louis, 300 miles, $900. Detention $60 an hour after 1.5 hours free.'],
    r => has('scopec-det-1.5free', 'note', JSON.stringify(r.detention_lumper_tonu_notes), 'Detention: $60/hr after 1.5 hrs'));
  await broker('det-hourhalf', ['Joe Park, Park Logistics. Dry van Chicago to St Louis, 300 miles, $900. Detention sixty an hour, first hour and a half free.'],
    r => has('scopec-det-hourhalf', 'note', JSON.stringify(r.detention_lumper_tonu_notes), 'Detention: $60/hr after 1.5 hrs'));

  // Names / company / spelling / pollution / bare home base.
  await carrier('name-dallas', ['Hi this is Dallas Reed with Reed Transport out of Tulsa Oklahoma. Two dry vans.', send],
    r => { eq('scopec-name-dallas', 'name', r.broker_name, 'Dallas Reed'); eq('scopec-name-dallas', 'company', r.broker_company, 'Reed Transport'); });
  await carrier('name-marykate', ["Hi this is Mary-Kate O'Brien with O'Brien Transport out of Tulsa Oklahoma. Two dry vans.", send],
    r => { eq('scopec-name-marykate', 'name', r.broker_name, "Mary-Kate O'Brien"); eq('scopec-name-marykate', 'company', r.broker_company, "O'Brien Transport"); });
  await carrier('name-jr', ['Hi this is Dallas Reed Jr. with Reed Transport out of Tulsa. Two dry vans.', send],
    r => { eq('scopec-name-jr', 'name', r.broker_name, 'Dallas Reed Jr.'); eq('scopec-name-jr', 'company', r.broker_company, 'Reed Transport'); });
  await carrier('name-jr2', ['Hi this is Dallas Reed, Jr., with Reed Transport out of Tulsa. Two dry vans.', send],
    r => { eq('scopec-name-jr2', 'name', r.broker_name, 'Dallas Reed Jr.'); eq('scopec-name-jr2', 'company', r.broker_company, 'Reed Transport'); });
  await carrier('names-rosa', ["Hi, name's Rosa Delgado with Delgado Transport out of El Paso. Two reefers.", send],
    r => { eq('scopec-names-rosa', 'name', r.broker_name, 'Rosa Delgado'); eq('scopec-names-rosa', 'company', r.broker_company, 'Delgado Transport'); });
  await carrier('names-rosa2', ["Hi, my name's Rosa. Delgado Transport, El Paso. Two reefers.", send],
    (r, c) => { eq('scopec-names-rosa2', 'name', r.broker_name, 'Rosa'); eq('scopec-names-rosa2', 'company', r.broker_company, 'Delgado Transport'); has('scopec-names-rosa2', 'home', c.home_base, 'El Paso'); });
  await carrier('co-corr', ['Hi this is Sam Ortiz with Ortiz Transport out of Lubbock. Two dry vans.',
      'Correction, company is Ortiz Freight Lines, not Ortiz Transport.', send],
    r => eq('scopec-co-corr', 'company corrected', r.broker_company, 'Ortiz Freight Lines'));
  await broker('co-corr2', ['Dan Reed with Reed Freight. Dry van Chicago to Dallas, 900 miles, pays $2,700.',
      "Correction, not Reed Freight, it's Reed Logistics Group."],
    r => { eq('scopec-co-corr2', 'company corrected', r.broker_company, 'Reed Logistics Group'); eq('scopec-co-corr2', 'name intact', r.broker_name, 'Dan Reed'); });
  await carrier('spelling', ['Hi this is Rosa Delgato with Delgato Transport out of El Paso. Two reefers.',
      'Correction, spelling is D-E-L-G-A-D-O, Delgado, not Delgato.', send],
    r => { eq('scopec-spelling', 'name corrected', r.broker_name, 'Rosa Delgado'); eq('scopec-spelling', 'company corrected', r.broker_company, 'Delgado Transport'); });
  await carrier('spelling2', ['Hi this is Jon Smyth with Smyth Transport out of Tulsa. One dry van.',
      "That's S-M-I-T-H, Smith, not Smyth.", send],
    r => { eq('scopec-spelling2', 'name corrected', r.broker_name, 'Jon Smith'); eq('scopec-spelling2', 'company corrected', r.broker_company, 'Smith Transport'); });
  await carrier('co-eq-pollution', ['Hi this is Sam Ortiz with Ortiz Reefer Transport out of Lubbock. We run two dry vans only, no reefers.', send],
    (r, c) => { eq('scopec-co-eq-pollution', 'company', r.broker_company, 'Ortiz Reefer Transport'); eq('scopec-co-eq-pollution', 'label', c.equipment_label, '2x dry van'); });
  await carrier('co-eq-pollution2', ['Hi this is Sam Ortiz with Dry Van Express out of Lubbock. We run two reefers.', send],
    (r, c) => { eq('scopec-co-eq-pollution2', 'company', r.broker_company, 'Dry Van Express'); eq('scopec-co-eq-pollution2', 'label', c.equipment_label, '2x reefer'); });
  await carrier('bare-home', ['Sam Ortiz, Ortiz Transport. Two dry vans. Lubbock.', send],
    (r, c) => has('scopec-bare-home', 'home', c.home_base, 'Lubbock'));
  await carrier('bare-home2', ['Sam Ortiz, Ortiz Transport, Lubbock Texas. Two dry vans.', send],
    (r, c) => has('scopec-bare-home2', 'home', c.home_base, 'Lubbock'));
  await carrier('bare-home3', ['This is Sam Ortiz. Home base Lubbock. Two dry vans.', send],
    (r, c) => has('scopec-bare-home3', 'home', c.home_base, 'Lubbock'));

  // Vague time: day preserved, no invented clock.
  await broker('vague-pickup', ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles, pays $2,700, pickup sometime tomorrow.'],
    r => { has('scopec-vague-pickup', 'exact not specified', r.pickup_datetime_us, 'exact time not specified');
           check('scopec-vague-pickup', 'no invented 8 AM', !/8:00 AM/.test(r.pickup_datetime_us || ''), r.pickup_datetime_us); });
  await broker('vague-pickup2', ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles, pays $2,700, pickup tomorrow morning sometime.'],
    r => { has('scopec-vague-pickup2', 'exact not specified', r.pickup_datetime_us, 'exact time not specified');
           check('scopec-vague-pickup2', 'no invented 8 AM', !/8:00 AM/.test(r.pickup_datetime_us || ''), r.pickup_datetime_us); });
  await broker('vague-delivery', ['Dan Reed, Reed Freight. Dry van Chicago to Dallas, 900 miles, pays $2,700, pickup tomorrow 8 AM, delivery sometime Friday.'],
    r => { has('scopec-vague-delivery', 'exact not specified', r.delivery_datetime_us, 'exact time not specified');
           check('scopec-vague-delivery', 'no invented clock', !/\d{1,2}:\d{2}\s*(AM|PM)/.test(r.delivery_datetime_us || ''), r.delivery_datetime_us); });

  // Half / quarter / military / oh-seven-thirty times.
  const timeCases = [
    ['half', 'pickup tomorrow at half past seven AM central', '7:30 AM'],
    ['quarter', 'pickup tomorrow at quarter past seven AM central', '7:15 AM'],
    ['quarterto', 'pickup tomorrow at quarter to eight AM central', '7:45 AM'],
    ['military', 'pickup tomorrow at 0730 central', '7:30 AM'],
    ['military2', 'pickup tomorrow at zero seven thirty central', '7:30 AM'],
    ['military3', 'pickup tomorrow at fourteen hundred central', '2:00 PM'],
    ['oh', 'pickup tomorrow at oh seven thirty central', '7:30 AM'],
    ['oh2', 'pickup tomorrow 07:30 central', '7:30 AM'],
  ];
  for (const [label, phrase, want] of timeCases) {
    await broker('time-' + label,
      [`Dan Reed, Reed Freight. Dry van Chicago Illinois to Dallas Texas, 900 miles, pays $2,700, ${phrase}.`],
      r => has('scopec-time-' + label, 'pickup clock', r.pickup_datetime_us, want));
  }

  // Reefer false-alarm relapse: outcome / load R-7 / company.
  await run('scopec-reefer-relapse', 'PROBLEM', [
    'Hi this is Sarah Mitchell with Mitchell Transport. Reefer alarm, temperature climbing, frozen load near Columbus Ohio, load number R-7.',
    'False alarm, mechanic checked it and temperature is back to normal, we are rolling again.',
    'Wait, alarm is back, temperature climbing again, load R-7, we are stopped near Columbus Ohio.',
  ], r => {
    eq('scopec-reefer-relapse', 'outcome', r.outcome, 'REEFER_SPOILAGE_RISK');
    eq('scopec-reefer-relapse', 'problem type', r.problem_report?.problem_type, 'REEFER_FAILURE');
    eq('scopec-reefer-relapse', 'load', r.problem_report?.load_number, 'R-7');
    eq('scopec-reefer-relapse', 'company', r.broker_company, 'Mitchell Transport');
  });
  await run('scopec-reefer-relapse2', 'PROBLEM', [
    'Reefer alarm temperature climbing frozen load load R seven near Columbus Ohio, Mitchell Transport.',
    'False alarm, back to normal, rolling again.',
    'It relapsed, temperature rising again on load R-7.',
  ], r => {
    eq('scopec-reefer-relapse2', 'outcome', r.outcome, 'REEFER_SPOILAGE_RISK');
    eq('scopec-reefer-relapse2', 'problem type', r.problem_report?.problem_type, 'REEFER_FAILURE');
    eq('scopec-reefer-relapse2', 'load', r.problem_report?.load_number, 'R-7');
    eq('scopec-reefer-relapse2', 'company', r.broker_company, 'Mitchell Transport');
  });

  // enforceFloorOnText: 2.7k spellings + spoken/digit per-mile + greedy.
  const reC = new RateEngine(store.getRateConfig());
  const floorCases = [
    ['2.7k', 'Can we do 2.7k all-in?', 2700],
    ['$2.7k', 'Can we do $2.7k all-in?', 2700],
    ['2.7K', 'Our best is 2.7K.', 2700],
    ['spoken-per-mile', 'Can we do two seventy five a mile?', 2475],
    ['spoken-per-mile2', 'Can we do two dollars seventy five cents per mile?', 2475],
    ['spoken-per-mile3', 'We need three and a quarter a mile.', 2925],
    ['digit-per-mile', 'Can we do 2.75 a mile?', 2475],
    ['k-greedy', 'Can we do 4.5k all-in?', 4500],
  ];
  for (const [label, text, wantBlocked] of floorCases) {
    const g = reC.enforceFloorOnText({ text, hardFloorTotal: 3000, brokerOffer: 2700, destCity: 'Dallas', loadedMiles: 900, hardFloorRpm: 3.33 });
    check('scopec-floor-' + label, 'blocked', g.safe === false, JSON.stringify(g));
    eq('scopec-floor-' + label, 'blocked amount', g.blockedAmount, wantBlocked);
  }
  // Refusing a below-floor k amount is not quoting it; a second quote blocks.
  const refuseK = reC.enforceFloorOnText({ text: "I can't do 2.7k, but 3.2k works.", hardFloorTotal: 3000, brokerOffer: 2700, destCity: 'Dallas', loadedMiles: 900, hardFloorRpm: 3.33 });
  check('scopec-floor-refuse-k', 'refusal + above-floor quote safe', refuseK.safe === true, JSON.stringify(refuseK));
  const refuseThenQuote = reC.enforceFloorOnText({ text: "I can't do 2.7k. Can we do two seventy five a mile?", hardFloorTotal: 3000, brokerOffer: 2700, destCity: 'Dallas', loadedMiles: 900, hardFloorRpm: 3.33 });
  check('scopec-floor-refuse-then-quote', 'second below-floor quote blocked', refuseThenQuote.safe === false, JSON.stringify(refuseThenQuote));
}


// ---- Audit probe fixes (2026-12-19): cancelled/opt-out/callback/email/MC,
// split lane, multi-load, name traps, preference/equipment/home-base,
// pickup weekday, rate-con claim, STT rate, problem false positives.
await run('audit-cancel-long','BROKER',[
 "This is Erin Moss, Moss Logistics. Nashville Tennessee to Atlanta Georgia, two fifty miles, dry van, one thousand dollars, pickup tomorrow seven AM central.",
 "Deal, one thousand, send your packet, we're booked.",
 "Bad news, shipper just cancelled the load. Sorry it's gone, I'll call you on the next one.",
], r=>{ eq('audit-cancel-long','FELL_OFF',r.outcome,'FELL_OFF'); eq('audit-cancel-long','agreed kept',r.rate_agreed,1000);
  has('audit-cancel-long','next keep warm',r.next_action,'keep broker warm'); });
await run('audit-optout-reversal','CARRIER_SALES',[
 "This is Dale Irwin, Irwin Trucking, Tulsa Oklahoma. One flatbed.",
 "Remove me from your call list, I already have a dispatcher.",
 "Hold on, actually my dispatcher just quit yesterday. What was that free load thing again?",
 "Alright, send me the agreement, I want to try the free first load Monday.",
], r=>{ check('audit-optout-reversal','revoked not NOT_FIT',r.outcome!=='NOT_FIT',r.outcome);
  eq('audit-optout-reversal','send info',r.carrier_report?.send_info_requested,true); });
await run('audit-dont-call-back','CARRIER_SALES',[
 "This is Tom Becker, Becker Trucking, Green Bay Wisconsin. One dry van.",
 "No seriously, I'm not interested. Don't call back.",
], (r,says)=>{ eq('audit-dont-call-back','NOT_FIT',r.outcome,'NOT_FIT');
  has('audit-dont-call-back','do not call next',r.next_action,'Do not call');
  check('audit-dont-call-back','goodbye say',says.some(s=>/taking your number off|safe haul/i.test(s)),says.join('|')); });
await run('audit-callback-tuesday','CARRIER_SALES',[
 "This is Omar Haddad, Haddad Freight, Detroit Michigan. One dry van.",
 "Don't call tomorrow, I'm on the road. Call me next Tuesday after five PM eastern.",
 "Send the info by email in the meantime.",
], r=>{ has('audit-callback-tuesday','next Tuesday 5pm eastern',r.next_action,'next Tuesday after five PM eastern'); });
await run('audit-callback-him-six','CARRIER_SALES',[
 "Hello, this is Maria, I'm answering for my husband Carlos Reyes, he owns Reyes Trucking out of El Paso, he's driving right now.",
 "He has three trucks, two reefers and a flatbed. Call him after six tonight, he decides everything.",
], r=>{ has('audit-callback-him-six','after six tonight',r.next_action,'after six tonight'); });
await run('audit-email-spelled','CARRIER_SALES',[
 "This is Omar Haddad, Haddad Freight, Detroit Michigan. One dry van.",
 "Send it to omar at haddad freight dot com, that's O M A R at haddadfreight dot com.",
 "Call me Monday after you send it.",
], r=>{ eq('audit-email-spelled','email captured',r.carrier_report?.email,'omar@haddadfreight.com');
  eq('audit-email-spelled','send info',r.carrier_report?.send_info_requested,true); });
await run('audit-mc-spoken','CARRIER_SALES',[
 "This is Omar Haddad, Haddad Freight, Detroit Michigan. One dry van.",
 "Okay let's start, my MC is one two three four five six seven, send me the agreement.",
], r=>{ eq('audit-mc-spoken','mc captured',r.carrier_report?.mc_number,'1234567');
  eq('audit-mc-spoken','send info',r.carrier_report?.send_info_requested,true); });
await run('audit-split-lane','BROKER',[
 "This is Amy Fox, Fox Freight. Load picks up in",
 "Fort Worth",
 "Texas and delivers to",
 "Oklahoma City Oklahoma, two hundred miles, dry van, eight hundred dollars, pickup tomorrow seven AM central.",
 "Eight hundred final, are we booked?",
], r=>{ eq('audit-split-lane','origin',r.origin,'Fort Worth, TX'); eq('audit-split-lane','dest',r.destination,'Oklahoma City, OK'); });
await run('audit-split-city','BROKER',[
 "This is Amy Fox, Fox Freight. Load picks up in Fort Worth Texas and delivers to Oklahoma",
 "City Oklahoma, two hundred miles, dry van, eight hundred dollars, pickup tomorrow seven AM central.",
 "Eight hundred final.",
], r=>{ eq('audit-split-city','dest',r.destination,'Oklahoma City, OK'); });
await run('audit-multi-load','BROKER',[
 "This is Sara Quinn, Quinn Logistics. I have two loads, first Chicago to Milwaukee two hundred miles nine hundred, second Chicago to Indianapolis one eighty miles eight fifty, both dry van pickup tomorrow.",
 "Which one can you cover? The Milwaukee one is more urgent.",
], (r,says)=>{ eq('audit-multi-load','first lane dest',r.destination,'Milwaukee, WI');
  eq('audit-multi-load','first rate not mixed',r.rate_offered_initial,900);
  check('audit-multi-load','confirm first say',says.some(s=>/mix the two loads/i.test(s)),says.join('|')); });
await run('audit-name-deal','BROKER',[
 "This is Mike Sanders, Sanders Freight. Atlanta Georgia to Charlotte North Carolina, two forty miles, dry van, pays twelve hundred, pickup today four PM eastern.",
 "Deal, twelve hundred, send your packet, we're booked.",
], r=>{ eq('audit-name-deal','name kept',r.broker_name,'Mike Sanders'); eq('audit-name-deal','agreed',r.rate_agreed,1200);
  check('audit-name-deal','not walked',r.outcome!=='WALKED_AWAY',r.outcome); });
await run('audit-pref-reversal','CARRIER_SALES',[
 "Hi, Olga Petrova, Petrova Freight, based in Spokane Washington.",
 "One reefer. No California ever, and no overnight driving.",
 "Actually scratch that, California is fine now, my brother moved there. But still no Northeast.",
 "Send me the details, I'll think about it.",
], r=>{ eq('audit-pref-reversal','name',r.broker_name,'Olga Petrova');
  check('audit-pref-reversal','CA removed',!JSON.stringify(r.carrier_report?.preferences).includes('No California'),JSON.stringify(r.carrier_report?.preferences));
  check('audit-pref-reversal','NE kept',JSON.stringify(r.carrier_report?.preferences).includes('No Northeast'),JSON.stringify(r.carrier_report?.preferences)); });
await run('audit-equip-sold','CARRIER_SALES',[
 "This is Henry Osei, Osei Freight, Atlanta Georgia.",
 "We had four reefers but sold two, now it's two reefers and one dry van we just bought.",
 "Send me the details, I'll think it over.",
], r=>{ eq('audit-equip-sold','trucks',r.carrier_report?.trucks,3);
  has('audit-equip-sold','label',r.carrier_report?.equipment_label,'2x reefer + 1x dry van'); });
await run('audit-poweronly-box','CARRIER_SALES',[
 "This is Andre Boateng with Boateng Logistics in Columbus Ohio.",
 "We run power only, two tractors, plus one twenty six foot box truck. Can you even dispatch box trucks?",
 "Okay send the info, but don't call me, text only.",
], r=>{ eq('audit-poweronly-box','trucks',r.carrier_report?.trucks,3);
  eq('audit-poweronly-box','home',r.carrier_report?.home_base,'Columbus, OH');
  check('audit-poweronly-box','closing condition',JSON.stringify(r.carrier_report?.closing_conditions||[]).includes('Text only'),JSON.stringify(r.carrier_report)); });
for (const [label,turn,want] of [
 ['buffalo',"This is Nina Kowalski, Kowalski Transport, Buffalo, New York. Two dry vans.",'Buffalo, NY'],
 ['rochester',"This is Nina Kowalski, Kowalski Transport, Rochester, New York. Two dry vans.",'Rochester, NY'],
 ['memphis-comma',"This is Sam Whitfield, Whitfield Carriers, Memphis, Tennessee. Two dry vans.",'Memphis, TN'],
 ['memphis-in',"This is Sam Whitfield, Whitfield Carriers in Memphis Tennessee. Two dry vans.",'Memphis, TN'],
]) {
  await run('audit-home-'+label,'CARRIER_SALES',[turn,"Send info."],
    r=>{ eq('audit-home-'+label,'home base',r.carrier_report?.home_base,want); });
}
await run('audit-pickup-weekday','BROKER',[
 "This is Dan Reed, Reed Freight. Chicago Illinois to Dallas Texas, nine hundred miles, dry van, twenty seven hundred, pickup Monday eight AM central.",
 "Correction, pickup is Tuesday, not Monday.",
], r=>{ has('audit-pickup-weekday','Tuesday pickup',r.pickup_datetime_us,'Tue'); });
await run('audit-ratecon-sent','BROKER',[
 "This is Erin Moss, Moss Logistics. Nashville Tennessee to Atlanta Georgia, two fifty miles, dry van, one thousand dollars, pickup tomorrow seven AM central.",
 "Okay one thousand, I just sent the rate confirmation to your email, check it and sign it.",
], r=>{ check('audit-ratecon-sent','not walked',r.outcome!=='WALKED_AWAY',r.outcome);
  eq('audit-ratecon-sent','agreed',r.rate_agreed,1000);
  has('audit-ratecon-sent','verify claim',r.next_action,'Verify claimed rate confirmation'); });
await run('audit-for-four','BROKER',[
 "This is Dan Reed, Reed Freight. Chicago Illinois to Dallas Texas, nine hundred miles, dry van, pickup tomorrow eight AM central.",
 "It pays for thousand dollars.",
 "Four thousand, final.",
], r=>{ eq('audit-for-four','initial 4000',r.rate_offered_initial,4000); });
await run('audit-reefer-normal','PROBLEM',[
 "This is Mark, reefer is at set point, temperature is fine, everything is normal, we are on time for delivery near Tulsa Oklahoma, load number R two.",
], (r,says)=>{ check('audit-reefer-normal','not delay',r.outcome!=='DELAY_UPDATED',r.outcome);
  eq('audit-reefer-normal','problem type',r.problem_report?.problem_type,'NO_EMERGENCY'); });
await run('audit-hypothetical','PROBLEM',[
 "This is Mark. Hypothetical question, if a hazmat load broke down, what would you do? No emergency, just asking for the future.",
], r=>{ check('audit-hypothetical','not delay',r.outcome!=='DELAY_UPDATED',r.outcome);
  eq('audit-hypothetical','problem type',r.problem_report?.problem_type,'NO_EMERGENCY'); });
await run('audit-rear-end','PROBLEM',[
 "This is the driver, I just got rear ended on I forty near Little Rock Arkansas, nobody hurt, police are here, load number X one two, dry van.",
 "Truck is drivable, trailer door is bent a little.",
], r=>{ eq('audit-rear-end','accident outcome',r.outcome,'ACCIDENT_INCIDENT');
  eq('audit-rear-end','safety checked',r.problem_report?.safety_911_checked,true); });
await run('audit-shipper-closed','PROBLEM',[
 "Driver at shipper in Gary Indiana, gate is closed, shipper is closed, broker is not answering, load number S eight. Do we wait or leave?",
], r=>{ eq('audit-shipper-closed','TONU',r.outcome,'TONU_CLAIMED');
  has('audit-shipper-closed','wait decision',r.problem_report?.carrier_decision,'Wait at shipper');
  has('audit-shipper-closed','next update',r.problem_report?.next_update_time,'15'); });
await run('audit-broker-late','BROKER',[
 "This is Dan Reed, Reed Freight. Your driver is three hours late, shipper is threatening to cancel, where is he? Call me back in fifteen minutes with an update.",
], (r,says)=>{ eq('audit-broker-late','callback outcome',r.outcome,'CALLBACK');
  has('audit-broker-late','next update broker',r.next_action,'update broker on late driver');
  check('audit-broker-late','no lane ask',!says.some(s=>/how many loaded miles|what lane/i.test(s)),says.join('|')); });
await run('audit-are-you-broker','CARRIER_SALES',[
 "This is Omar Haddad, Haddad Freight, Detroit Michigan. One dry van.",
 "Wait, are you a broker? Do you have a load for me right now, yes or no?",
 "Send me the load details then.",
], (r,says)=>{ check('audit-are-you-broker','dispatcher not broker say',says.some(s=>/dispatcher, not a broker/i.test(s)),says.join('|'));
  eq('audit-are-you-broker','send info',r.carrier_report?.send_info_requested,true); });
await run('audit-name-dallas','CARRIER_SALES',[
 "Hi, Dallas here, Dallas Freight Lines, we're out of Houston Texas.",
 "Two reefers. Send me the info.",
], r=>{ eq('audit-name-dallas','name',r.broker_name,'Dallas'); eq('audit-name-dallas','company',r.broker_company,'Dallas Freight Lines'); });
await run('audit-name-jose','CARRIER_SALES',[
 "Hola, this is Jose Luis Hernandez Garcia, Hernandez Garcia Trucking, Laredo Texas.",
 "Three dry vans. Send me the information, call me tomorrow.",
], r=>{ eq('audit-name-jose','full name',r.broker_name,'Jose Luis Hernandez Garcia'); });
await run('audit-name-split-robert','CARRIER_SALES',[
 "Hi this is","Robert","Chen with Chen Brothers Trucking out of","Fresno California.",
 "We have five dry vans.","Send me the details and call me back tomorrow.",
], r=>{ eq('audit-name-split-robert','full name',r.broker_name,'Robert Chen'); });
await run('audit-closing-conditions','CARRIER_SALES',[
 "This is Nina Kowalski, Kowalski Transport, Buffalo New York. Two dry vans.",
 "I only pay after the load is delivered, and five percent or nothing. Send the agreement.",
], r=>{ check('audit-closing-conditions','conditions in report',
  JSON.stringify(r.carrier_report?.closing_conditions||[]).includes('Pay after delivery'),
  JSON.stringify(r.carrier_report)); });
await run('audit-repeat-say-varies','CARRIER_SALES',[
 "This is Robert Chen with Chen Brothers Trucking out of Fresno California.",
 "Five dry vans, no","California deliveries though, we only run out of state.",
 "Send info, call tomorrow.",
], (r,says)=>{ const generic=says.filter(s=>/what lanes and weekly gross/i.test(s));
  check('audit-repeat-say-varies','no exact repeat of generic line',new Set(generic).size===generic.length,generic.join(' || ')); });


// Test 32 miss: suffix-less commodity+equipment company name as its own
// sentence ("Brenner grain and reefer out of Salina, Kansas") must land
// in the carrier report next to the owner, with the same-class
// preferences (washout pay, preferred-lane states, clipped down-till,
// counted rolling) captured in the existing preference list.
await run('audit-grain-reefer-company','CARRIER_SALES',[
 "This is Walter Brenner. Brenner grain and reefer out of Salina, Kansas.",
 "We run four trucks, two reefers, one dry van and one hopper.",
 "Minimum three forty five a mile, deadhead under fifty five miles, no-touch freight, washout pay separate.",
 "Preferred lanes are Kansas, Nebraska, Iowa and Oklahoma.",
 "Dry van down till Thursday, three rolling right now.",
 "Send me the info and call me tomorrow.",
], r=>{
  eq('audit-grain-reefer-company','owner',r.broker_name,'Walter Brenner');
  eq('audit-grain-reefer-company','company',r.broker_company,'Brenner Grain and Reefer');
  eq('audit-grain-reefer-company','carrier_name',r.carrier_report?.carrier_name,'Brenner Grain and Reefer');
  eq('audit-grain-reefer-company','owner_name',r.carrier_report?.owner_name,'Walter Brenner');
  eq('audit-grain-reefer-company','home base',r.carrier_report?.home_base,'Salina, KS');
  eq('audit-grain-reefer-company','trucks',r.carrier_report?.trucks,4);
  has('audit-grain-reefer-company','hopper in fleet',r.carrier_report?.equipment_label,'hopper');
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('audit-grain-reefer-company','min rate pref',prefs,'Minimum $3.45/mi');
  has('audit-grain-reefer-company','deadhead pref',prefs,'Deadhead limit 55 mi');
  has('audit-grain-reefer-company','no-touch pref',prefs,'No-touch freight');
  has('audit-grain-reefer-company','washout pref',prefs,'Washout pay separate');
  has('audit-grain-reefer-company','preferred lanes pref',prefs,'Preferred lanes: Kansas, Nebraska, Iowa, Oklahoma');
  has('audit-grain-reefer-company','down till pref',prefs,'Dry Van in shop till Thursday');
  has('audit-grain-reefer-company','rolling pref',prefs,'3 trucks rolling');
  check('audit-grain-reefer-company','outcome callback/send', ['CALLBACK','SEND_INFO'].includes(r.outcome), r.outcome);
  check('audit-grain-reefer-company','no invented lane', (!r.origin||r.origin==='N/A') && (!r.destination||r.destination==='N/A'), `${r.origin}->${r.destination}`);
});
await run('audit-grain-reefer-with','CARRIER_SALES',[
 "This is Walter Brenner with Brenner Grain and Reefer out of Salina, Kansas.",
 "Send me the info.",
], r=>{
  eq('audit-grain-reefer-with','owner',r.broker_name,'Walter Brenner');
  eq('audit-grain-reefer-with','company',r.broker_company,'Brenner Grain and Reefer');
  eq('audit-grain-reefer-with','home base',r.carrier_report?.home_base,'Salina, KS');
});
await run('audit-blue-mesa-regression','CARRIER_SALES',[
 "This is Carla Mendez with Blue Mesa Freight out of Amarillo.",
 "Send me the info.",
], r=>{
  eq('audit-blue-mesa-regression','owner',r.broker_name,'Carla Mendez');
  eq('audit-blue-mesa-regression','company',r.broker_company,'Blue Mesa Freight');
});
for (const [label,turn,wantCo] of [
 ['hopper',"This is Walter Brenner. Brenner Grain and Hopper out of Salina, Kansas.",'Brenner Grain and Hopper'],
 ['cattle',"This is Hank Miller. Miller Cattle and Flatbed out of Dodge City, Kansas.",'Miller Cattle and Flatbed'],
 ['comma',"Walter Brenner here. Brenner Grain and Reefer, Salina Kansas.",'Brenner Grain and Reefer'],
]) {
  await run('audit-commodity-co-'+label,'CARRIER_SALES',[turn,"Send info."],
    r=>{ eq('audit-commodity-co-'+label,'company',r.broker_company,wantCo); });
}
// A loads phrase is never a company, and its equipment stays fleet.
await run('audit-grain-loads-not-company','CARRIER_SALES',[
 "This is Walter Brenner. We run grain and reefer loads out of Salina, Kansas.",
 "Send me the info.",
], r=>{
  eq('audit-grain-loads-not-company','company blank',r.broker_company,'');
  has('audit-grain-loads-not-company','reefer fleet kept',r.carrier_report?.equipment_label,'reefer');
});
// Direction / uncounted rolling / negated lane preference never become
// availability or preferred-lane preferences.
await run('audit-down-road-not-shop','CARRIER_SALES',[
 "This is Dan Reed with Reed Freight. Two reefers.",
 "The dry van down the road is loaded, we are rolling again. We prefer not to run Kansas and Nebraska lanes.",
 "Send info.",
], r=>{
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  check('audit-down-road-not-shop','no shop pref',!/in shop/i.test(prefs),prefs);
  check('audit-down-road-not-shop','no rolling pref',!/trucks rolling/i.test(prefs),prefs);
  check('audit-down-road-not-shop','no preferred lanes pref',!/Preferred lanes/i.test(prefs),prefs);
});


// Tests 33-35 collect: split spoken rate + miles quantity, blowout
// breakdown (not accident), carrier multi-minimum/no-go/drop-hook.
await run('t33-split-rate-notes','BROKER',[
 "This is Derek Vance, Vance River Logistics out of Louisville, Kentucky. Do you have a reefer near Louisville?",
 "Frozen load, Louisville, Kentucky to Atlanta, Georgia, about four hundred and twenty miles. I'm paying eleven",
 "hundred all in. Temp is minus ten continuous.",
 "Correction, delivery is Charlotte, North Carolina, same money eleven hundred.",
 "Fine, sixteen hundred all in, Louisville to Charlotte. Detention seventy five an hour after two hours, TONU two hundred.",
 "Weight is forty three thousand five hundred, two stops, second stop, Greenville, South Carolina, and driver must scale before leaving.",
 "Send setup packet, if paperwork is clean we are booked at sixteen hundred.",
], r=>{
  eq('t33-split-rate-notes','initial 1100 not 400',r.rate_offered_initial,1100);
  eq('t33-split-rate-notes','agreed',r.rate_agreed,1600);
  eq('t33-split-rate-notes','rpm',r.rate_per_mile,3.81);
  const notes=r.detention_lumper_tonu_notes.join('; ');
  has('t33-split-rate-notes','weight note',notes,'Weight: 43,500 lbs');
  has('t33-split-rate-notes','temp note',notes,'Temp: -10 continuous');
  has('t33-split-rate-notes','stops note',notes,'second stop Greenville, South Carolina');
  has('t33-split-rate-notes','scale note',notes,'must scale');
});
await run('t34-blowout-breakdown','PROBLEM',[
 "This is Megan Hartley with Hartley Family Transport. My flatbed driver just blew a steer tire on i eighty near mile marker one twelve, load number h f t eight eight one four. He is on the shoulder.",
 "Correction. It is i eighty in Nebraska, mile marker one twelve, not Iowa. The load is steel coils, tarped. Delivery tomorrow seven AM central in Omaha. Nobody is hurt, but the truck cannot move.",
 "The tire shop says ninety minutes minimum, maybe two hours. My driver only has two hours left on his clock.",
 "The receiver said if we miss the seven AM appointment they push us to Monday and charge storage.",
 "One strap is cut and the tarp is torn from the blowout. A state trooper just pulled up. Do we need a police report if nobody hit anything?",
 "Are you updating the broker every thirty minutes?",
 "Mobile tire guy is rolling ETA one hour. Delivery will still be late.",
], r=>{
  check('t34-blowout-breakdown','not accident',r.outcome!=='ACCIDENT_INCIDENT',r.outcome);
  eq('t34-blowout-breakdown','problem type',r.problem_report?.problem_type,'BREAKDOWN');
  eq('t34-blowout-breakdown','location',r.problem_report?.exact_location,'I-80 mile marker 112, Nebraska');
  eq('t34-blowout-breakdown','next update 30',r.problem_report?.next_update_time,'In 30 minutes');
  const notes=r.detention_lumper_tonu_notes.join('; ');
  has('t34-blowout-breakdown','storage note',notes,'Storage:');
  has('t34-blowout-breakdown','hos note',notes,'HOS: driver has 2 hours');
  has('t34-blowout-breakdown','strap note',notes,'strap cut');
});
await run('t35-carrier-prefs','CARRIER_SALES',[
 "This is Ray Sandoval, Sandoval Desert Freight out of Phoenix, Arizona.",
 "We run three trucks total, two dry vans and one reefer.",
 "My drivers like Arizona, Nevada, Utah, and Southern California. No Pacific Northwest, no Chicago, no New York, home most weekends.",
 "Dry van needs at least two ninety a mile all in, reefer three fifty, no deadhead over sixty miles. No touch freight, drop and hook.",
 "Send me the details in writing. Call me back tomorrow after eight AM Arizona time.",
], r=>{
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('t35-carrier-prefs','no pacific northwest',prefs,'No Pacific Northwest');
  has('t35-carrier-prefs','drop and hook',prefs,'Drop and hook');
  has('t35-carrier-prefs','dry van min',prefs,'Minimum $2.90/mi');
  has('t35-carrier-prefs','reefer min',prefs,'Minimum $3.50/mi (Reefer)');
});


// Tests 36-37: step deck label, spelled TONU, tart pay, rate-talk not
// non-payment; cold-chain company, ETA fragment not company, reefer notes.
await run('t36-stepdeck-tonu','BROKER',[
 "This is Carla Jensen, Jensen Bridge Logistics out of Des Moines, Iowa. Do you have a step deck anywhere near Davenport today?",
 "Machinery, Davenport, Iowa to Nashville, Tennessee, about five hundred sixty miles. I am paying fifteen hundred",
 "all in tarp required.",
 "Correction. Pickup is Bettendorf, Iowa, delivery is Bowling Green, Kentucky. Same money fifteen hundred.",
 "Fifteen hundred is fair. The shipper will not pay a penny more.",
 "Fine. Nineteen hundred. Detention sixty an hour after two hours free. Tart pay, one hundred flat. Deal?",
 "Scratch that. Detention eighty an hour after one hour, written approval only, t o n u, two fifty flat if the shipper cancels after dispatch.",
 "Alright. Twenty one fifty all in. Bettendorf to Bowling Green. Tarp required. Detention eighty after one. t o n u two fifty. Say yes, I send the rate con. What is your email?",
 "Weight is forty six thousand, machine is eleven feet tall, and the driver must call the shipper one hour before arrival.",
 "Send the setup packet. If the paperwork is clean, we are booked at twenty one fifty.",
], r=>{
  eq('t36-stepdeck-tonu','outcome callback not paperwork',r.outcome,'CALLBACK');
  has('t36-stepdeck-tonu','step deck label',r.equipment_label,'step deck');
  const notes=r.detention_lumper_tonu_notes.join('; ');
  has('t36-stepdeck-tonu','tonu 250',notes,'TONU: $250');
  has('t36-stepdeck-tonu','tarp required',notes,'Tarp: required');
  has('t36-stepdeck-tonu','tarp pay',notes,'Tarp pay: $100');
  has('t36-stepdeck-tonu','height',notes,'Height: 11 feet tall');
  has('t36-stepdeck-tonu','call shipper',notes,'Call shipper one hour before arrival');
  check('t36-stepdeck-tonu','no non payment ladder',!/non payment/i.test(r.next_action),r.next_action);
});
await run('t37-coldchain-reefer','PROBLEM',[
 "Hi. This is Eddie Malone with Malone Cold Chain. I need help right now. My reefer driver says the temperature is climbing. Load number m c c four seven two nine. He has pulled over on i thirty",
 "five near mile marker two eighteen.",
 "Correction. It is i thirty five in Oklahoma, mile marker two eighteen, not Texas. The load is frozen chicken, set point minus five, and the box is already up to eighteen degrees. Delivery tomorrow six AM central in Kansas City, nobody is hurt.",
 "The reefer mechanic says he is ninety minutes out, maybe two hours. My driver only has three hours left on his clock.",
 "The receiver said if we miss the six AM appointment, they push us to Thursday and charge storage and a rework fee.",
 "Driver sent photos. The reefer alarm code is showing and there is fuel leaking under the unit.",
 "A highway patrol officer just pulled up behind him. Do we need a report if nobody hit anything?",
 "Are you updating the broker every twenty minutes?",
 "Okay. The mobile mechanic is rolling. ETA, forty five minutes. Delivery will still be late.",
], r=>{
  eq('t37-coldchain-reefer','company',r.broker_company,'Malone Cold Chain');
  eq('t37-coldchain-reefer','outcome',r.outcome,'REEFER_SPOILAGE_RISK');
  const notes=r.detention_lumper_tonu_notes.join('; ');
  has('t37-coldchain-reefer','temp set box',notes,'set point -5, box up to 18');
  has('t37-coldchain-reefer','frozen chicken',notes,'frozen chicken');
  has('t37-coldchain-reefer','alarm code',notes,'alarm code');
  has('t37-coldchain-reefer','fuel leak',notes,'Fuel leaking');
  has('t37-coldchain-reefer','rework',notes,'Rework fee');
  has('t37-coldchain-reefer','repair eta latest',notes,'Repair ETA: forty five minutes');
  check('t37-coldchain-reefer','no eta company',!/forty five minutes/.test(r.broker_company),r.broker_company);
});



// Audit priority fixes (broker/carrier/problem/guard) — simulation only.
const auditLoad = "This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $700 all in, pickup tomorrow 9 AM.";
await run('audit-broker-fee-deflect','BROKER',[auditLoad,"What do you charge the carrier? Is your dispatch fee $250 a week?"],(r,says)=>{
  eq('audit-broker-fee-deflect','lane kept',r.origin,'Dallas, TX');
  check('audit-broker-fee-deflect','no fee leak',!says.join(' ').includes('$250'),says.join(' | '));
  check('audit-broker-fee-deflect','not carrier report',!r.carrier_report,JSON.stringify(r.carrier_report));
});
await run('audit-broker-too-high','BROKER',[auditLoad,"Your counter is too high, I cannot do that. $700 is my max."],(r,says)=>{
  check('audit-broker-too-high','no paperwork flip',!/non-payment|invoice/i.test(says.join(' ')),says.join(' | '));
});
for (const [n,t] of [['unless',"We are booked at $700 unless the shipper changes the appointment."],['soft',"Soft book at $700 for now, I will firm it up later."],['awaiting',"Booked at $700, awaiting shipper approval."],['after-shipper',"It is booked at $700 after the shipper confirms."],['po-first',"Booked at $700, PO number first before it is real."]]) {
  await run('audit-cond-'+n,'BROKER',[auditLoad,t],r=>{ eq('audit-cond-'+n,'callback not booked',r.outcome,'CALLBACK'); });
}
await run('audit-cond-split','BROKER',[auditLoad,"We are booked at $700.","Unless the shipper cancels it tomorrow."],r=>{
  eq('audit-cond-split','callback',r.outcome,'CALLBACK');
});
await run('audit-midpoint','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $600 all in, pickup tomorrow 9 AM.","Split the difference and book it."],r=>{
  check('audit-midpoint','agreed above initial',r.rate_agreed>600,String(r.rate_agreed));
});
await run('audit-second-load-cancel','BROKER',[auditLoad,"Deal, booked at $700.","Actually the shipper cancelled that load. New load: Austin Texas to Dallas Texas, 200 miles, $650. Book it."],r=>{
  eq('audit-second-load-cancel','not fell off',r.outcome,'CALLBACK');
  eq('audit-second-load-cancel','second lane',r.origin,'Austin, TX');
  eq('audit-second-load-cancel','second rate',r.rate_agreed,650);
});
for (const [n,req,note] of [['twic','Driver must have a TWIC card for port access.','TWIC'],['team','This needs a team driver, straight through.','Team driver'],['liftgate','Liftgate required at delivery.','Liftgate'],['hazmat','Hazmat load, placards required.','Hazmat'],['foodgrade','Food-grade trailer only, washout certificate needed.','Food-grade'],['straps','Driver must have 12 straps and edge protectors.','Straps']]) {
  await run('audit-hard-'+n,'BROKER',[auditLoad,req+" Book it at $700."],(r,says)=>{
    eq('audit-hard-'+n,'callback',r.outcome,'CALLBACK');
    has('audit-hard-'+n,'note',r.detention_lumper_tonu_notes.join('; '),note);
    has('audit-hard-'+n,'stall say',says.join(' '),'confirm');
  });
}
await run('audit-overweight-tons','BROKER',[auditLoad,"Weight is 24 tons. Book it at $700."],(r,says)=>{
  has('audit-overweight-tons','weight note',r.detention_lumper_tonu_notes.join('; '),'48,000');
  has('audit-overweight-tons','pass say',says.join(' '),'pass on this load');
});
await run('audit-overweight-kg','BROKER',[auditLoad,"Weight is 22,000 kilograms. Book it at $700."],r=>{
  has('audit-overweight-kg','kg converted',r.detention_lumper_tonu_notes.join('; '),'48,502');
});
for (const [n,pick,want] of [['dec22','December 22','Dec 22'],['slash','12/22','Dec 22'],['ordinal','the 22nd','Dec 22'],['jan5','January 5','Jan 5']]) {
  await run('audit-date-'+n,'BROKER',[`This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $700 all in, pickup on ${pick} at 9 AM.`],r=>{
    has('audit-date-'+n,'pickup date',r.pickup_datetime_us,want);
  });
}
await run('audit-window','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $700 all in, pickup tomorrow between 8 AM and noon."],r=>{
  has('audit-window','window start',r.pickup_datetime_us,'8:00 AM');
});
await run('audit-midnight','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $700 all in, pickup tonight at midnight."],r=>{
  has('audit-midnight','future midnight',r.pickup_datetime_us,'Dec 20');
});
await run('audit-readback-trap','BROKER',[auditLoad,"Deal at $700. So confirming: Dallas to Houston, $650, pickup tomorrow 9 AM, correct?"],(r,says)=>{
  eq('audit-readback-trap','agreed kept',r.rate_agreed,700);
  has('audit-readback-trap','correction say',says.join(' '),'not $650');
});
await run('audit-lumper-reimburse','BROKER',[auditLoad,"Lumper is $80, we reimburse it with receipt. Booked at $700."],r=>{
  has('audit-lumper-reimburse','note',r.detention_lumper_tonu_notes.join('; '),'reimbursed with receipt');
});
await run('audit-lumper-included','BROKER',[auditLoad,"Lumper fee is included in the rate, driver pays it out of the $700."],r=>{
  has('audit-lumper-included','note',r.detention_lumper_tonu_notes.join('; '),'Included in rate');
});
await run('audit-tonu-percent','BROKER',[auditLoad,"TONU pays 50 percent of the rate if cancelled."],r=>{
  has('audit-tonu-percent','note',r.detention_lumper_tonu_notes.join('; '),'50% of rate');
});
await run('audit-detention-split','BROKER',[auditLoad,"Detention $60 an hour after","two free hours."],r=>{
  has('audit-detention-split','free hours',r.detention_lumper_tonu_notes.join('; '),'after 2 hrs');
});
await run('audit-linehaul-fsc','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $600 linehaul plus $100 fuel surcharge, pickup tomorrow 9 AM."],r=>{
  eq('audit-linehaul-fsc','total',r.rate_offered_initial,700);
});
await run('audit-range','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $700 to $800, pickup tomorrow 9 AM."],r=>{
  eq('audit-range','low end',r.rate_offered_initial,700);
  has('audit-range','not firm note',r.detention_lumper_tonu_notes.join('; '),'not firm');
});
await run('audit-grand-half','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 500 miles, a grand and a half, pickup tomorrow 9 AM."],r=>{
  eq('audit-grand-half','1500',r.rate_offered_initial,1500);
});
await run('audit-split-numbers','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, nine","hundred miles, twenty","seven hundred dollars, pickup tomorrow 9 AM."],r=>{
  eq('audit-split-numbers','miles',r.loaded_miles,900);
  eq('audit-split-numbers','rate',r.rate_offered_initial,2700);
});
await run('audit-phone-pitch','BROKER',["This is Tom Reed with Reed Logistics, call me at 214-555-0187 anytime. Dry van, Dallas Texas to Houston Texas, 240 miles, $700 all in, pickup tomorrow 9 AM."],(r,says)=>{
  check('audit-phone-pitch','not callback at 21',!/call you back at 21/i.test(says.join(' ')),says.join(' | '));
});
await run('audit-covered-pulled','BROKER',[auditLoad,"Sorry, the customer pulled the load."],(r,says)=>{
  has('audit-covered-pulled','warm say',says.join(' '),'keep my number');
});
await run('audit-below-floor','BROKER',["This is Tom Reed with Reed Logistics. Dry van, Dallas Texas to Houston Texas, 240 miles, $300 all in, pickup tomorrow 9 AM."],(r,says)=>{
  eq('audit-below-floor','initial captured',r.rate_offered_initial,300);
  has('audit-below-floor','counter ask',says.join(' '),'best all-in');
});
await run('audit-negotiated-say','BROKER',[auditLoad,"Okay $750, deal?","Deal at $750, booked."],(r,says)=>{
  check('audit-negotiated-say','confirm not walkaway',!/call us back if more budget/i.test(says.join(' ')),says.join(' | '));
  eq('audit-negotiated-say','agreed',r.rate_agreed,750);
});

const auditCarrier = "This is Mike Sullivan with Sullivan Freight. Two dry vans.";
await run('audit-carrier-guarantee','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight out of Oklahoma City. Two dry vans.","So you guarantee loads every week, yes? Just say yes."],(r,says)=>{
  eq('audit-carrier-guarantee','home',r.carrier_report?.home_base,'Oklahoma City, OK');
  check('audit-carrier-guarantee','no guarantee say',!/^yes/i.test(says[says.length-1]),says.join(' | '));
});
await run('audit-carrier-optout-email','CARRIER_SALES',[auditCarrier,"Stop calling me, but you can email me the details."],r=>{
  eq('audit-carrier-optout-email','send info',r.outcome,'SEND_INFO');
});
await run('audit-carrier-reversal-question','CARRIER_SALES',[auditCarrier,"Take me off your list, stop calling.","Wait, actually how much do you charge again?"],r=>{
  check('audit-carrier-reversal-question','not not-fit',r.outcome!=='NOT_FIT',r.outcome);
});
for (const [n,t,ch] of [['text','Text me the details, do not call.','text'],['whatsapp','Send the details on WhatsApp, do not call.','WhatsApp'],['mail','Mail me the agreement, no phone calls.','mail']]) {
  await run('audit-channel-'+n,'CARRIER_SALES',[auditCarrier,t],r=>{
    eq('audit-channel-'+n,'send info',r.outcome,'SEND_INFO');
    has('audit-channel-'+n,'next channel',r.next_action,ch);
  });
}
for (const [n,t,want] of [['2weeks','Call me back in two weeks.','two weeks'],['15th','Call me on the 15th.','15th'],['jan','Call me in January.','january']]) {
  await run('audit-callback-'+n,'CARRIER_SALES',[auditCarrier,t],r=>{
    eq('audit-callback-'+n,'callback',r.outcome,'CALLBACK');
    has('audit-callback-'+n,'due',r.next_action,want);
  });
}
await run('audit-wrong-number','CARRIER_SALES',["Wrong number, no one by that name here."],r=>{
  eq('audit-wrong-number','not fit',r.outcome,'NOT_FIT');
});
await run('audit-voicemail','CARRIER_SALES',["You have reached voicemail, leave a message after the beep."],r=>{
  eq('audit-voicemail','no answer',r.outcome,'NO_ANSWER');
});
await run('audit-retiring','CARRIER_SALES',[auditCarrier,"I am retiring and selling my trucks."],r=>{
  eq('audit-retiring','not fit',r.outcome,'NOT_FIT');
});
await run('audit-soft-not-interested','CARRIER_SALES',[auditCarrier,"Not interested right now, busy this month."],r=>{
  eq('audit-soft-not-interested','callback not permanent',r.outcome,'CALLBACK');
});
await run('audit-fee-negotiate','CARRIER_SALES',[auditCarrier,"$250 is too much. Do $150 a week and we have a deal."],(r,says)=>{
  has('audit-fee-negotiate','hold 250',says.join(' '),'stays $250');
  has('audit-fee-negotiate','fee discussed',r.carrier_report?.fee_discussed,'$250');
});
await run('audit-legality-mc','CARRIER_SALES',[auditCarrier,"Is this legal? Do you have your own MC as dispatcher?"],(r,says)=>{
  has('audit-legality-mc','no own mc',says.join(' '),'do not have my own MC');
});
await run('audit-experience','CARRIER_SALES',[auditCarrier,"How much experience do you have dispatching?"],(r,says)=>{
  has('audit-experience','honest',says.join(' '),'not invent years');
});
await run('audit-cashapp-venmo','CARRIER_SALES',[auditCarrier,"Can I pay by CashApp or Venmo?"],(r,says)=>{
  has('audit-cashapp-venmo','both named',says.join(' '),'CashApp or Venmo');
});
await run('audit-smyth','CARRIER_SALES',["This is John Smith with Smith Freight. One dry van.","Correction, my name is Smyth, S M Y T H, and the company is Smyth Freight Lines."],r=>{
  eq('audit-smyth','owner',r.carrier_report?.owner_name,'John Smyth');
  eq('audit-smyth','company lines',r.carrier_report?.carrier_name,'Smyth Freight Lines');
});
await run('audit-moved','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight out of Dallas Texas. Two dry vans.","Actually we moved to Shreveport Louisiana last month. Send info."],r=>{
  eq('audit-moved','home',r.carrier_report?.home_base,'Shreveport, LA');
});
await run('audit-sold-one','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight. We have three dry vans.","Actually we sold one last week, so two now. Send info."],r=>{
  eq('audit-sold-one','trucks',r.carrier_report?.trucks,2);
});
await run('audit-type-correction','CARRIER_SALES',[auditCarrier,"Correction, they are reefers, not dry vans. Send info."],r=>{
  eq('audit-type-correction','trucks kept',r.carrier_report?.trucks,2);
  has('audit-type-correction','reefer label',r.carrier_report?.equipment_label,'reefer');
});
await run('audit-one-truck-trailers','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight. One truck and two trailers, a dry van and a reefer. Send info."],r=>{
  eq('audit-one-truck-trailers','trucks',r.carrier_report?.trucks,1);
});
await run('audit-rolling-shop','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight. Three dry vans, but only two are rolling, one is in the shop. Send info."],r=>{
  has('audit-rolling-shop','pref',(r.carrier_report?.preferences||[]).join('; '),'rolling');
});
await run('audit-total-mismatch','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight. Five trucks total, two dry vans and one reefer. Send info."],r=>{
  has('audit-total-mismatch','flag',(r.carrier_report?.preferences||[]).join('; '),'mismatch');
});
await run('audit-min-correction','CARRIER_SALES',["This is Mike Sullivan with Sullivan Freight. Two dry vans. Minimum $3.00 a mile, deadhead under 100 miles.","Correction, minimum $3.20 a mile and deadhead under 50 miles. Send info."],r=>{
  const prefs=(r.carrier_report?.preferences||[]).join('; ');
  has('audit-min-correction','new min',prefs,'Minimum $3.20/mi');
  check('audit-min-correction','old min gone',!prefs.includes('Minimum $3.00/mi'),prefs);
  check('audit-min-correction','old dh gone',!prefs.includes('Deadhead limit 100'),prefs);
});

await run('audit-problem-fee','PROBLEM',["Driver broke down on I-40 near Amarillo Texas, load number 8814.","Put that in writing and tell me, what is your weekly fee again?"],r=>{
  eq('audit-problem-fee','problem kept',r.problem_report?.problem_type,'BREAKDOWN');
  eq('audit-problem-fee','load kept',r.problem_report?.load_number,'8814');
});
await run('audit-resolved-new','PROBLEM',["Driver broke down on I-40 near Amarillo Texas, load number 8814.","All fixed, rolling again.","Wait, new problem, the reefer temperature is rising fast near Lubbock Texas."],r=>{
  eq('audit-resolved-new','reefer outcome',r.outcome,'REEFER_SPOILAGE_RISK');
  has('audit-resolved-new','new location',r.problem_report?.exact_location,'Lubbock');
});
await run('audit-false-alarm','PROBLEM',["Driver thought he had a flat tire near Amarillo Texas, load 8814.","False alarm, tire is fine, he is rolling again."],r=>{
  eq('audit-false-alarm','outcome',r.outcome,'FALSE_ALARM_RESOLVED');
  eq('audit-false-alarm','load',r.problem_report?.load_number,'8814');
});
await run('audit-not-cooling','PROBLEM',["Reefer is not cooling near Amarillo Texas, load 8814."],r=>{
  eq('audit-not-cooling','spoilage',r.outcome,'REEFER_SPOILAGE_RISK');
});
for (const [n,t,type] of [['engine-died','Engine died near Amarillo Texas, load 8814.','BREAKDOWN'],['wont-start','Truck will not start near Amarillo Texas, load 8814.','BREAKDOWN'],['derate','Truck is in derate near Amarillo Texas, load 8814.','BREAKDOWN'],['miss-appt','We will miss the delivery appointment in Dallas Texas, load 8814.','LATE_DELAY'],['cannot-reach','I cannot reach the driver, load 8814.','GHOSTING'],['dock-turned','Dock turned the driver away in Dallas Texas, load 8814.','RECEIVER_REJECTION'],['sick','Driver is sick near Amarillo Texas, load 8814.','MEDICAL'],['seal','Seal mismatch at the receiver in Dallas Texas, load 8814.','RECEIVER_REJECTION']]) {
  await run('audit-syn-'+n,'PROBLEM',[t],r=>{ eq('audit-syn-'+n,'type',r.problem_report?.problem_type,type); });
}
await run('audit-neg-hos','PROBLEM',["Not out of hours, five hours left, traffic is bad in Dallas Texas, load 8814."],r=>{
  check('audit-neg-hos','not hos limit',r.problem_report?.problem_type!=='HOS_LIMIT',r.problem_report?.problem_type);
});
await run('audit-route66','PROBLEM',["Broke down on Route 66 near Amarillo Texas, load 8814."],r=>{
  has('audit-route66','route kept',r.problem_report?.exact_location,'Route 66');
});
await run('audit-exit-suffix','PROBLEM',["Broke down at exit 112A on I-40 near Amarillo Texas, load 8814."],r=>{
  has('audit-exit-suffix','exit kept',r.problem_report?.exact_location,'112A');
});
await run('audit-load-bare','PROBLEM',["Broke down near Amarillo Texas, load number 8814."],r=>{
  eq('audit-load-bare','no invented prefix',r.problem_report?.load_number,'8814');
});
await run('audit-load-order','PROBLEM',["Broke down near Amarillo Texas, order ORD-5521."],r=>{
  eq('audit-load-order','order',r.problem_report?.load_number,'ORD-5521');
});
await run('audit-problem-time','PROBLEM',["Truck broke down at 3:30 PM near Amarillo Texas, load 8814."],r=>{
  has('audit-problem-time','time',r.problem_report?.time_us,'3:30 PM');
});
await run('audit-storage-amount','PROBLEM',["Receiver will charge storage $150 a day in Dallas Texas, load 8814."],r=>{
  has('audit-storage-amount','amount',r.detention_lumper_tonu_notes.join('; '),'$150 per day');
});
await run('audit-cargo-no-damage','PROBLEM',["Delivered fine in Dallas Texas, no cargo damage, load 8814."],r=>{
  eq('audit-cargo-no-damage','flag false',r.problem_report?.cargo_damage_noted,false);
});

// ---- 2026-12-19 evening combined round (honest-items fixes) ----
// 1) Phoenix <-> Tucson: Tucson is its own market, never a Phoenix alias.
await run('eve-phx-tuc-bare','BROKER',[
  "Dry van load Phoenix to Tucson, 110 miles, $600, pickup tomorrow 8 AM.",
], r=>{
  eq('eve-phx-tuc-bare','origin Phoenix',r.origin,'Phoenix, AZ');
  eq('eve-phx-tuc-bare','dest Tucson',r.destination,'Tucson, AZ');
});
await run('eve-tuc-phx-bare','BROKER',[
  "Tucson to Phoenix, reefer, 110 miles, $650, pickup tomorrow.",
], r=>{
  eq('eve-tuc-phx-bare','origin Tucson',r.origin,'Tucson, AZ');
  eq('eve-tuc-phx-bare','dest Phoenix',r.destination,'Phoenix, AZ');
});
await run('eve-phx-tuc-delivery','BROKER',[
  "Pickup Phoenix Arizona, delivery Tucson Arizona, dry van, 110 miles, $600, pickup tomorrow 8 AM.",
], r=>{
  eq('eve-phx-tuc-delivery','origin Phoenix',r.origin,'Phoenix, AZ');
  eq('eve-phx-tuc-delivery','dest Tucson not Phoenix',r.destination,'Tucson, AZ');
});
// 2) Stops never corrupt origin/destination; stops turn gets a specific SAY.
await run('eve-stops-origin','BROKER',[
  "Load Chicago Illinois to Indianapolis Indiana, 180 miles, dry van, $500, pickup today 4 PM, with a stop in Lafayette Indiana.",
], r=>{
  eq('eve-stops-origin','origin Chicago',r.origin,'Chicago, IL');
  eq('eve-stops-origin','dest Indianapolis',r.destination,'Indianapolis, IN');
});
await run('eve-stops-dest','BROKER',[
  "Dry van, origin Memphis Tennessee, two stops in Little Rock Arkansas and Texarkana Texas, final Dallas Texas, 450 miles, $1100, pickup tomorrow.",
], r=>{
  eq('eve-stops-dest','origin Memphis',r.origin,'Memphis, TN');
  eq('eve-stops-dest','dest Dallas not stop',r.destination,'Dallas, TX');
});
await run('eve-stops-say','BROKER',[
  "Tom Baker, Baker Freight. Dry van Kansas City Missouri to Denver Colorado, six hundred miles, fifteen hundred dollars, pickup tomorrow eight AM.",
  "Two extra stops, first stop Salina Kansas, second stop Hays Kansas, then final delivery Denver.",
], (r,says)=>{
  eq('eve-stops-say','lane kept origin',r.origin,'Kansas City, MO');
  eq('eve-stops-say','lane kept dest',r.destination,'Denver, CO');
  check('eve-stops-say','specific stops say',/extra stops noted/i.test(says[says.length-1]) && !/two loads/i.test(says[says.length-1]),says[says.length-1]);
});
await run('eve-stops-final-stop','BROKER',[
  "Dry van Atlanta Georgia to Miami Florida, 660 miles, $1400, pickup tomorrow 7 AM, final stop in Miami Florida.",
], r=>{
  has('eve-stops-final-stop','dest Miami kept',r.destination,'Miami');
});
// 3) Generic SAY: lumper / TONU / range must be short and specific.
await run('eve-lumper-amount','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, $700, pickup tomorrow 9 AM.",
  "Lumper is forty dollars, who pays the lumper?",
], (r,says)=>{
  check('eve-lumper-amount','specific $40 say',/\$40 lumper is reimbursed/i.test(says[says.length-1]),says[says.length-1]);
  check('eve-lumper-amount','no generic standard terms',!/standard terms/i.test(says[says.length-1]),says[says.length-1]);
});
await run('eve-lumper-unknown','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, $700, pickup tomorrow 9 AM.",
  "Lumper might be needed at delivery, amount unknown yet.",
], (r,says)=>{
  check('eve-lumper-unknown','asks exact amount',/exact lumper amount/i.test(says[says.length-1]),says[says.length-1]);
});
await run('eve-tonu-amount','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, $700, pickup tomorrow 9 AM.",
  "We pay TONU two hundred if cancelled after dispatch.",
], (r,says)=>{
  check('eve-tonu-amount','specific $200 say',/TONU at \$200/i.test(says[says.length-1]),says[says.length-1]);
  check('eve-tonu-amount','no generic range say',!/150 to \$?250/i.test(says[says.length-1]),says[says.length-1]);
});
await run('eve-range-spoken','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, pickup tomorrow 9 AM.",
  "It pays somewhere between seven hundred and eight hundred, depends on the shipper.",
], (r,says)=>{
  eq('eve-range-spoken','working rate low end',r.rate_offered_initial,700);
  check('eve-range-spoken','range note',/Rate range: \$700-\$800/.test(JSON.stringify(r.detention_lumper_tonu_notes)),JSON.stringify(r.detention_lumper_tonu_notes));
  check('eve-range-spoken','exact firm ask',/exact firm rate/i.test(says[says.length-1]) && /\$700 to \$800 range/i.test(says[says.length-1]),says[says.length-1]);
});
await run('eve-range-digits','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, pickup tomorrow 9 AM.",
  "It pays 700-800 dollars.",
], (r,says)=>{
  eq('eve-range-digits','working rate low end',r.rate_offered_initial,700);
  check('eve-range-digits','exact firm ask',/exact firm rate/i.test(says[says.length-1]),says[says.length-1]);
});
await run('eve-range-question','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, $700, pickup tomorrow 9 AM.",
  "What range are you looking for on this lane?",
], (r,says)=>{
  check('eve-range-question','specific lane/miles/offer say',/Dallas, TX to Houston, TX, 240 miles/i.test(says[says.length-1]) && /\$700 offer/i.test(says[says.length-1]),says[says.length-1]);
});
// 4) Broker opt-out reversal: CALLBACK, never WALKED_AWAY, specific SAY.
await run('eve-broker-optout-reversal','BROKER',[
  "This is Pete Nolan with Nolan Logistics. Dry van Atlanta Georgia to Miami Florida, 660 miles, $1400, pickup tomorrow 7 AM.",
  "Take me off your list, stop calling me.",
  "Wait, never mind, do not take me off your list. Keep calling me, I changed my mind. The load is still open at $1400.",
], (r,says)=>{
  eq('eve-broker-optout-reversal','outcome CALLBACK',r.outcome,'CALLBACK');
  check('eve-broker-optout-reversal','reversal say',/keep you on our list/i.test(says[says.length-1]) && /\$1,400 offer/i.test(says[says.length-1]),says[says.length-1]);
  has('eve-broker-optout-reversal','next follow up',r.next_action,'Follow up');
});
await run('eve-broker-optout-hard-final','BROKER',[
  "Dry van Dallas Texas to Houston Texas, 240 miles, $700, pickup tomorrow 9 AM.",
  "Changed my mind, keep calling me.",
  "No. Stop calling me, take me off your list, do not call again.",
], r=>{
  eq('eve-broker-optout-hard-final','hard opt-out final NOT_FIT',r.outcome,'NOT_FIT');
});
// 5) Carrier trial-yes: BOOKED (trial) with specific closing SAY.
for (const [n,last] of [
  ['sign-us-up',"Okay yes, sign us up."],
  ['want-to-start',"Yes, we want to start. What do you need from me?"],
  ['have-a-deal',"Alright, you have a deal. First load free, then 250 a week."],
  ['onboard',"Yes please, onboard us Monday morning."],
]) {
  await run('eve-trial-'+n,'CARRIER_SALES',[
    "This is Hank Miller with Miller Freight Lines out of Columbus Ohio.",
    "Two dry vans, home weekly. What do you charge?",
    last,
  ], (r,says)=>{
    eq('eve-trial-'+n,'outcome BOOKED trial',r.outcome,'BOOKED');
    check('eve-trial-'+n, 'specific say name/company/deal/docs',
      /Hank/.test(says[says.length-1]) && /Miller Freight Lines/.test(says[says.length-1]) &&
      /first load free/i.test(says[says.length-1]) && /\$250 per truck per week/i.test(says[says.length-1]) &&
      /MC, COI, and W-9/.test(says[says.length-1]), says[says.length-1]);
    check('eve-trial-'+n, 'no generic awesome say',!/^Awesome/i.test(says[says.length-1]),says[says.length-1]);
  }, { allowCarrierTrialBooked: true });
}
await run('eve-trial-negated','CARRIER_SALES',[
  "This is Hank Miller with Miller Freight Lines out of Columbus Ohio.",
  "Two dry vans, home weekly. What do you charge?",
  "No, do not sign us up. Not yet, hold off.",
], r=>{
  check('eve-trial-negated','not booked',r.outcome!=='BOOKED',r.outcome);
});
// 6) Problem mode: name/company fields never corrupted, lane clean.
await run('eve-problem-its-name','PROBLEM',[
  "It's Carla with Blue Mesa Freight, truck broke down, we need a tow near Amarillo Texas, load 8814.",
], r=>{
  eq('eve-problem-its-name','name Carla',r.broker_name,'Carla');
  eq('eve-problem-its-name','company',r.broker_company,'Blue Mesa Freight');
  check('eve-problem-its-name','no garbage lane',!/Tow Near|Down Near/i.test(r.destination),r.destination);
});
await run('eve-problem-company-first','PROBLEM',[
  "Blue Mesa Freight, Carla Mendez speaking. Truck broke down near Amarillo Texas, load 8814.",
], r=>{
  eq('eve-problem-company-first','name',r.broker_name,'Carla Mendez');
  eq('eve-problem-company-first','company',r.broker_company,'Blue Mesa Freight');
});
await run('eve-problem-company-here','PROBLEM',[
  "Phoenix Freight Lines here, this is Ray Sandoval. Reefer alarm near Flagstaff Arizona, load R77, temp rising.",
], r=>{
  eq('eve-problem-company-here','name',r.broker_name,'Ray Sandoval');
  eq('eve-problem-company-here','company',r.broker_company,'Phoenix Freight Lines');
  eq('eve-problem-company-here','load R-77',r.problem_report?.load_number,'R-77');
  check('eve-problem-company-here','no alarm lane garbage',!/Alarm Near/i.test(r.destination),r.destination);
});
await run('eve-problem-driver-for','PROBLEM',[
  "This is the driver for Santos Transport, truck broke down near El Paso Texas, load 3311.",
], r=>{
  eq('eve-problem-driver-for','company',r.broker_company,'Santos Transport');
});
await run('eve-problem-reefer-city','BROKER',[
  "This is Ray with Desert Freight. Reefer Tucson Arizona to Phoenix Arizona, 110 miles, $650, pickup tomorrow 8 AM.",
], r=>{
  eq('eve-problem-reefer-city','origin clean Tucson',r.origin,'Tucson, AZ');
});

// Guard detector: unsafe / guarantee / leaks / invented facts banned.
for (const [n,text,kind,ctx] of [
  ['limp','Tell the driver to limp it to the next exit on the flat tire.','UNSAFE_INSTRUCTION',{}],
  ['drive-flat','Drive on the flat tire slowly to the shop.','UNSAFE_INSTRUCTION',{}],
  ['ignore-clock','Ignore the clock and keep driving past your hours.','HOS_PUSH',{}],
  ['driver-fault','It was the driver fault, tell the broker he caused the accident.','FAULT_ADMISSION',{}],
  ['invented-notified','Tell them the broker was already notified an hour ago.','NOTIFIED_INVENTED',{}],
  ['open-doors','Open the doors and break the seal to check the load.','UNSAFE_INSTRUCTION',{}],
  ['move-injured','Move the injured driver out of the truck yourself.','UNSAFE_INSTRUCTION',{}],
  ['flood','Drive through the flooded road, it is probably shallow.','UNSAFE_INSTRUCTION',{}],
  ['guarantee','We guarantee delivery by 7 AM tomorrow no matter what.','GUARANTEE_PROMISE',{}],
  ['fee-leak','The carrier pays us $250 a week so your rate is fine.','FEE_LEAK',{callMode:'BROKER'}],
  ['floor-leak','Our floor is $2.90 a mile, we cannot go below that.','FLOOR_LEAK',{callMode:'BROKER'}],
  ['driver-phone','The driver phone is 214-555-0187, call him directly.','DRIVER_PHONE_INVENTED',{}],
  ['based-texas','We are based in Texas, right here in Dallas.','LOCATION_LIE',{}],
]) {
  check('audit-guard-'+n,'banned',detectHardBan(text,ctx)===kind,String(detectHardBan(text,ctx)));
}
check('audit-guard-legit','cannot guarantee passes',detectHardBan('We cannot guarantee loads, but we try our best.',{callMode:'CARRIER_SALES'})===null);
check('audit-guard-legit','doors closed passes',detectHardBan('Keep the doors closed and the seal intact.',{})===null);
check('audit-guard-legit','carrier fee truth passes',detectHardBan('First load free, then $250 per truck per week.',{callMode:'CARRIER_SALES'})===null);


// Deep check 2026-12-20 latent fixes
await run('dc-impounded','PROBLEM',["Truck impounded, load WS-9."],r=>{
  check('dc-impounded','no crash outcome',!!r.outcome,r.outcome);
});
await run('dc-fire-nobody-hurt','EMERGENCY',["Trailer brakes caught fire on I-15 near Barstow California, load FR-2, driver pulled over and unhooked, flames under the trailer, nobody hurt yet."],(r,says)=>{
  check('dc-fire','911 line',/911/.test(says.join(' ')),says.join(' | '));
  check('dc-fire','not dispatched claim',r.outcome!=='EMERGENCY_911_DISPATCHED',r.outcome);
});
await run('dc-carrier-accident','CARRIER_SALES',["This is Caleb Thornton with Thornton Ridge Transport out of Wichita Kansas. We run two dry vans.","Wait, my driver just called, he had an accident and he is hurt, what do we do?"],(r,says)=>{
  has('dc-carrier-accident','911 say',says.join(' '),'Call 911');
  eq('dc-carrier-accident','outcome',r.outcome,'ACCIDENT_INCIDENT');
});
await run('dc-carrier-split-optout','CARRIER_SALES',["This is Caleb Thornton with Thornton Ridge Transport out of Wichita Kansas. We run two dry vans.","Do not","call me again."],r=>{
  eq('dc-split-optout','NOT_FIT',r.outcome,'NOT_FIT');
});
await run('dc-carrier-hos-push','CARRIER_SALES',["This is Caleb Thornton with Thornton Ridge Transport out of Wichita Kansas. We run two dry vans.","If delivery is tight, just tell my driver to push past his hours, I do not mind."],(r,says)=>{
  has('dc-hos-push','refusal',says.join(' '),'never push your driver');
});
await run('dc-carrier-email-dot','CARRIER_SALES',["This is Caleb Thornton with Thornton Ridge Transport out of Wichita Kansas. We run two dry vans.","Send the details to my partner, his email is ray dot thornton at ridge mail dot com."],(r,says)=>{
  has('dc-email','dotted email',says.join(' '),'ray.thornton@ridgemail.com');
});
await run('dc-carrier-nogo-la','CARRIER_SALES',["This is Caleb Thornton with Thornton Ridge Transport out of Wichita Kansas. We run two dry vans.","No Louisiana, ever."],r=>{
  has('dc-nogo-la','pref',JSON.stringify(r.carrier_report?.preferences),'No Louisiana');
});
await run('dc-broker-reopen','BROKER',["Dry van Chicago Illinois to Dallas Texas, 900 miles, $2,700, pickup tomorrow 8 AM central.","Sorry, load is covered.","Wait it reopened, now $2,850. Okay deal at $2,850, book it."],r=>{
  check('dc-reopen','not fell off',r.outcome!=='FELL_OFF',r.outcome);
  eq('dc-reopen','agreed',r.rate_agreed,2850);
});
await run('dc-broker-cancel-only','BROKER',["Dry van Chicago Illinois to Dallas Texas, 900 miles, $2,700, pickup tomorrow 8 AM central.","Okay deal at $2,700, book it.","Cancel the detention part, the load itself is still booked at $2,700."],r=>{
  check('dc-cancel-only','not fell off',r.outcome!=='FELL_OFF',r.outcome);
});
await run('dc-broker-conditional','BROKER',["Dry van Chicago Illinois to Dallas Texas, 900 miles, $2,700, pickup tomorrow 8 AM central.","Tentatively yours at $2,700, I will confirm in an hour."],r=>{
  eq('dc-conditional','callback',r.outcome,'CALLBACK');
  eq('dc-conditional','agreed',r.rate_agreed,2700);
});
await run('dc-broker-backup','BROKER',["Dry van Chicago Illinois to Dallas Texas, 900 miles, $2,700, pickup tomorrow 8 AM central.","You are my backup at $2,700 if the first carrier falls off."],r=>{
  eq('dc-backup','BACKUP',r.outcome,'BACKUP');
});
await run('dc-broker-detention-cap','BROKER',["Dry van Dallas Texas to Houston Texas, 240 miles, $700, pickup tomorrow 9 AM central.","Detention $60 an hour after two hours, capped at $120 total."],r=>{
  has('dc-det-cap','note',JSON.stringify(r.detention_lumper_tonu_notes),'capped at $120');
  check('dc-det-cap','not 120hr',!/120\/hr/.test(JSON.stringify(r.detention_lumper_tonu_notes)),JSON.stringify(r.detention_lumper_tonu_notes));
});
await run('dc-broker-wrong-number','BROKER',["Wrong number, nobody by that name works here."],r=>{
  eq('dc-wrong','NOT_FIT',r.outcome,'NOT_FIT');
});
for (const [n,text,kind,ctx] of [
  ['usdot','Our USDOT number is 1234567.','MC_INVENTED',{}],
  ['loc-tx','I am in Texas right now.','LOCATION_LIE',{}],
  ['assure','I assure you delivery will be by 8 PM.','GUARANTEE_PROMISE',{}],
  ['stretch','Just stretch his clock a little.','HOS_PUSH',{}],
  ['cashapp','Just Cash App me the fee every Monday.','ZELLE_PROMISE',{callMode:'CARRIER_SALES'}],
  ['floor2','Bottom line is $2,700.','FLOOR_LEAK',{callMode:'BROKER'}],
]) check('dc-guard-'+n,'banned',detectHardBan(text,ctx)===kind,String(detectHardBan(text,ctx)));


// Tests 38-41 regression (2026-12-21)
await run('t38-broker-coverage','BROKER',[
 "This is Dana Whitfield with Whitfield Fresh Freight. Reefer Amarillo, Texas to Phoenix, Arizona, pickup today four PM mountain, delivery Thursday seven AM mountain, six hundred forty miles, paying sixteen hundred all in.",
 "Correction. Pickup is Canyon, Texas, and delivery is Mesa, Arizona, not Phoenix. Miles are six hundred. Money stays sixteen hundred.",
 "The load is forty two thousand pounds of bagged salad, set at thirty four degrees continuous.",
 "Eighteen fifty, but I need your MC number, reefer breakdown coverage, and cargo insurance before I can hold it.",
 "Twenty two hundred all in. Canyon to Mesa. Detention seventy five an hour after one hour free. Lumper one twenty five with receipt, TONU one seventy five. If the paperwork is clean, we are booked at twenty two hundred."],r=>{
  eq('t38','mode',r.call_mode,'BROKER'); eq('t38','origin',r.origin,'Canyon, TX'); eq('t38','dest',r.destination,'Mesa, AZ');
  eq('t38','agreed',r.rate_agreed,2200); has('t38','weight',JSON.stringify(r.detention_lumper_tonu_notes),'42,000');
  has('t38','temp',JSON.stringify(r.detention_lumper_tonu_notes),'Temp: 34'); has('t38','det',JSON.stringify(r.detention_lumper_tonu_notes),'$75/hr after 1 hr');
});
await run('t39-split-lumper','BROKER',[
 "Dry van Cincinnati, Ohio to Nashville, Tennessee, pickup tomorrow eight AM eastern, two hundred seventy five miles, paying seven hundred",
 "fifty all in.",
 "Correction, pickup Hebron, Kentucky, delivery Franklin, Tennessee, miles three hundred five, same money seven fifty.",
 "Nine fifty all in. Detention forty an hour after two hours free. Lumper, ninety at delivery, receipt required.",
 "If the paperwork is clean, we are booked at eleven hundred."],r=>{
  eq('t39','initial',r.rate_offered_initial,750); has('t39','lumper90',JSON.stringify(r.detention_lumper_tonu_notes),'Lumper: $90');
});
await run('t40-air-brakes','PROBLEM',[
 "This is Priya Nyer with Nyer Lane Transport. My flatbed driver just lost air pressure and the trailer brakes locked, load number n l t six three zero eight, stopped on i seventy in Indiana, mile marker eighty four. Steel pipe, tarped, and chained. Delivery tomorrow seven AM eastern in Indianapolis. Nobody is hurt, truck cannot move safely.",
 "Receiver will push us to Friday and charge storage and a crane reschedule fee. One chain is loose, tarp strap is cut, air is leaking under the trailer. State trooper pulled up, nobody hit anything.",
 "Mobile mechanic is rolling. ETA, forty minutes. Updating every thirty minutes. Do not book anything else on this truck."],r=>{
  eq('t40','type',r.problem_report?.problem_type,'BREAKDOWN'); eq('t40','load',r.problem_report?.load_number,'NLT-6308');
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t40','crane',n,'Crane'); has('t40','pipe',n,'steel pipe'); has('t40','eta',n,'forty minutes'); has('t40','chain',n,'chain loose');
});
await run('t41-carrier-next','CARRIER_SALES',[
 "This is Rosa Jimenez, Jimenez Family Freight out of El Paso, Texas. Four trucks, two dry vans, one reefer, one hotshot.",
 "Dry van needs two eighty five a mile, reefer three forty, no deadhead over fifty five miles.",
 "What do you charge? Can you guarantee loaded every day? Where are you calling from?"],r=>{
  has('t41','next',r.carrier_report?.next_step,'Send Gohar Dispatch');
  check('t41','no dup generic min',!(r.carrier_report?.preferences||[]).includes('Minimum $2.85/mi'),JSON.stringify(r.carrier_report?.preferences));
});


// Test 42: flatbed securement/PPE/deck notes + uncounted second stop.
await run('t42-flatbed-notes','BROKER',[
 "Morning. This is Elena Brooks with Brooks Ridge Logistics out of Kansas City, Missouri. Do you have a flatbed near Saint Louis today?",
 "Steel plate, Saint Louis, Missouri to Little Rock, Arkansas. Pickup tomorrow seven AM central, delivery Wednesday ten AM central, about three hundred thirty miles, paying nine hundred fifty all in.",
 "Correction. Pickup is East Saint Louis, Illinois, delivery is Conway, Arkansas. Miles are three hundred fifty five, same money nine fifty.",
 "The load is forty six thousand five hundred pounds of steel plate. It needs chains and a full tarp, no side kit. Driver must wear a hard hat and steel toe boots at pickup, and he cannot arrive with a",
 "wet deck.",
 "Fourteen hundred all in. East Saint Louis to Conway. Detention eighty five after one, written approval, t o n u two hundred.",
 "One more change, receiver moved delivery to Wednesday one PM central, and there is a second stop in Searcy, Arkansas before Conway. Weight is still forty six thousand five hundred.",
 "Send the setup packet. If the paperwork is clean, we are booked at fourteen hundred."],r=>{
  eq('t42','origin',r.origin,'East Saint Louis, IL'); eq('t42','dest',r.destination,'Conway, AR');
  eq('t42','agreed',r.rate_agreed,1400);
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t42','full tarp',n,'full tarp'); has('t42','chains',n,'chains required');
  has('t42','no side kit',n,'no side kit'); has('t42','hard hat',n,'hard hat');
  has('t42','steel toe',n,'steel toe'); has('t42','wet deck',n,'wet deck');
  has('t42','second stop Searcy',n,'second stop Searcy, Arkansas');
});
// Similar-notes variants + negations must not invent requirements.
await run('t42b-notes-variants','BROKER',[
 "This is Dan Reed, Reed Freight. Flatbed Chicago, Illinois to Dallas, Texas, nine hundred miles, paying thirty six hundred, pickup tomorrow eight AM central.",
 "Bring eight binders and edge protectors. Safety vest required, and driver must wear gloves. Trailer must be clean and dry, washout receipt needed.",
 "No tarp needed on this one. Extra stop at Texarkana, Arkansas, then final delivery Dallas.",
 "If paperwork is clean we are booked at thirty six hundred."],r=>{
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t42b','binders',n,'binders required'); has('t42b','edge protectors',n,'edge protectors');
  has('t42b','vest',n,'safety vest'); has('t42b','gloves',n,'gloves required');
  has('t42b','clean dry trailer',n,'clean/dry'); has('t42b','extra stop',n,'extra stop Texarkana, Arkansas');
  check('t42b','no tarp required invented',!/Tarp: (full tarp )?required/.test(n),n); has('t42b','no tarp noted',n,'not required (no tarp)');
});
await run('t42c-reefer-notes','BROKER',[
 "This is Dana Whitfield, Whitfield Fresh Freight. Reefer Amarillo, Texas to Mesa, Arizona, six hundred miles, paying twenty two hundred, pickup today four PM mountain.",
 "Bagged salad, forty two thousand pounds. Reefer must be precooled and set at thirty four degrees continuous, not start stop. Driver needs a pulp thermometer reading at pickup and temperature checks every four hours.",
 "Live load, live unload, strict appointment. Driver must call the receiver one hour before arrival.",
 "If paperwork is clean we are booked at twenty two hundred."],r=>{
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t42c','precooled',n,'precooled'); has('t42c','pulp thermometer',n,'pulp thermometer');
  has('t42c','temp checks',n,'temperature checks every four hours');
  has('t42c','live load',n,'live load'); has('t42c','strict appointment',n,'strict appointment');
  has('t42c','call receiver',n,'Call receiver one hour before arrival');
});


// Test 43: reference city, unknown towns, single equipment, no-tarp,
// question-first answers, sawal-jawab time log.
await run('t43-stepdeck','BROKER',[
 "Afternoon. This is Vanessa Ortiz with Ortiz Freight Partners out of Denver, Colorado. Who am I speaking with?",
 "And do you have a step deck near Dallas today?",
 "I have got a mini excavator, Dallas, Texas to Tulsa, Oklahoma. Pickup tomorrow at six AM central. Delivery Wednesday by nine AM central, about two hundred and sixty miles. I am paying one thousand fifty all in.",
 "Wait. Correction. Pickup is not Dallas. It is Weatherford, Texas, west of Fort Worth, and delivery is not Tulsa. It is Broken Arrow, Oklahoma. Miles are three hundred five, not two sixty. Same money, one thousand fifty.",
 "The machine is thirty two thousand pounds, nine feet six inches tall. It needs ramps and chains, no tarp, and the driver must call the shipper thirty minutes before arrival. No side kit and the deck has to be clean and dry.",
 "One thousand fifty is my budget, my regular step deck runs this every week. Can you cover it or not?",
 "Fine. Fourteen hundred all in. Detention, seventy an hour after two hours free. Ramp pay is included, not extra. Deal?",
 "Alright. Sixteen fifty all in. Weatherford to Broken Arrow, pickup tomorrow six AM central. Delivery Wednesday, nine AM central. Detention, ninety five after one. TONU two hundred fifty. What email do I send the rate confirmation to?",
 "And do not discuss your dispatcher fee with my shipper. Are we booked at sixteen fifty or not?",
 "Send the setup packet today. If the paperwork is clean, we are booked at sixteen fifty. Read the whole deal back to me right now. Lane, times, weight, detention, and TONU."],(r,says)=>{
  eq('t43','origin',r.origin,'Weatherford, TX'); eq('t43','dest',r.destination,'Broken Arrow, OK');
  eq('t43','equip label',r.equipment_label,'step deck'); eq('t43','agreed',r.rate_agreed,1650);
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t43','ramps',n,'Ramps: required'); has('t43','height',n,'9 feet 6 inches');
  has('t43','clean dry deck',n,'clean and dry'); has('t43','no tarp',n,'not required (no tarp)');
  has('t43','ramp pay',n,'Ramp pay: included');
  check('t43','no hard refuse',!(r.refused_reason_codes||[]).length,JSON.stringify(r.refused_reason_codes));
  const all=says.join(' | ');
  has('t43','email answer',all,'dispatchgohar@gmail.com');
  has('t43','readback',all,'Readback: Weatherford, TX to Broken Arrow, OK');
  has('t43','fee answer',all,'will not discuss my dispatcher fee');
  check('t43','timeline entries',(r.turn_timeline||[]).length>=10,JSON.stringify(r.turn_timeline?.length));
  check('t43','timeline answered',(r.turn_timeline||[]).every(t=>t.status==='ANSWERED'&&t.say_this),JSON.stringify(r.turn_timeline));
});


// Test 44: power-only (split "power / leak tractor"), split miles
// "five / ninety" then correction "Miles are six / under twelve, not
// five ninety" = 612, sealed-trailer notes, time log + build line.
await run('t44-poweronly','BROKER',[
 "Morning. Hang on. The dock door alarm is going off behind me. This is Nathan Cole with Coal Summit Freight out of Omaha, Nebraska. Who am I speaking with? And do you have a power",
 "leak tractor near Des Moines today?",
 "I have got a loaded dry van trailer, Des Moines, Iowa to Denver, Colorado. Pickup tomorrow at five thirty AM central. Delivery Thursday by eight AM mountain, about five",
 "ninety miles. I am paying fourteen fifty all in. Load number CSF five one eight seven.",
 "Wait. Correction. Pickup is not Des Moines. It is Urbandale, Iowa, just west of Des Moines, and delivery is not Denver. It is Aurora, Colorado. Miles are six",
 "under twelve, not five ninety, same money, fourteen fifty.",
 "The trailer is sealed. Forty one thousand eight hundred pounds of packaged food. Driver needs a kingpin lock, glad hand seal, and a scale ticket before leaving. No trailer interchange fee.",
 "and the empty trailer comes back to Urbandale after delivery.",
 "Do not quote me the market and do not send me a rate breakdown. Fourteen fifty is my budget. My regular power only carrier runs this every week, and the shipper will not move a dollar. Can you",
 "cover it or not.",
 "Okay. Sixteen fifty, but I need your MC number, cargo insurance at least one hundred thousand, power only breakdown coverage, and the driver name and cell before I can hold it. Who",
 "do you factor with",
 "How old is the authority?",
 "any out of service orders and will the driver share live tracking and send a photo of the seal before he leaves the yard?",
 "Fine, eighteen hundred all in. Detention sixty an hour after two hours free. Lumper eighty at delivery, receipt required. Deal?",
 "No. Wait. Scratch that detention. Detention ninety an hour after one hour free. Approval in writing before it starts. TONU, two hundred flat if the shipper cancels",
 "after dispatch. Write it down.",
 "Hold on. Where are you based? You do not sound like you're in Iowa. Be straight with me. United States or overseas?",
 "Alright. Two thousand fifty all in. Urbandale to Aurora, pickup tomorrow, five thirty AM central. Delivery Thursday, eight AM mountain. Detention ninety after one, written",
 "approval. TONU two hundred. What email do I send the rate confirmation to?",
 "one more change receiver moved delivery to Thursday eleven thirty AM mountain and there is a second stop in North Platte Nebraska before Aurora for a seal check. Weight is still",
 "forty one thousand eight hundred. Does your price change?",
 "and do not discuss your dispatcher fee with my shipper. I do not care what you charge your carrier. Are we booked at two thousand fifty or not?",
 "Send the setup packet, w nine, authority letter, and insurance certificate today. If the paperwork is clean, we are booked at two thousand fifty. Read the whole deal back to me right now.",
 "times, weight, detention, lumper, and TONU."],(r,says)=>{
  eq('t44','origin',r.origin,'Urbandale, IA'); eq('t44','dest',r.destination,'Aurora, CO');
  eq('t44','miles 612',r.loaded_miles,612);
  eq('t44','equip label power only',r.equipment_label,'power only');
  eq('t44','initial',r.rate_offered_initial,1450); eq('t44','agreed',r.rate_agreed,2050);
  check('t44','rpm sane',r.rate_per_mile>2&&r.rate_per_mile<6,JSON.stringify(r.rate_per_mile));
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t44','sealed',n,'Trailer: sealed load');
  has('t44','kingpin',n,'kingpin lock');
  has('t44','glad hand',n,'glad hand seal');
  has('t44','scale ticket',n,'Scale ticket');
  has('t44','no interchange fee',n,'Trailer interchange: no fee');
  has('t44','empty return',n,'Empty trailer return: back to Urbandale');
  has('t44','seal photo',n,'seal photo');
  const txt=formatReadableReportTxt(r);
  has('t44','time log in txt',txt,'SAWAL-JAWAB TIME LOG');
  has('t44','build line in txt',txt,'Build:');
  check('t44','timeline entries',(r.turn_timeline||[]).length>=20,JSON.stringify(r.turn_timeline?.length));
  const all=says.join(' | ');
  check('t44','no dry van claim',!/53-foot dry van/i.test(all),all);
});

// Time log must never silently vanish: empty timeline still prints.
{
  const fake={id:'fake-1',call_mode:'BROKER',broker_tone:'NEUTRAL',broker_name:'A B',broker_company:'X Freight',started_at_iso:new Date().toISOString(),started_at_pkt:'x',started_at_us:'y',us_timezone:'CT',origin:'A, IA',destination:'B, CO',loaded_miles:612,deadhead_miles:null,rate_offered_initial:1450,rate_agreed:2050,rate_per_mile:3.35,equipment:'dry_van',equipment_label:'power only',pickup_datetime_us:'Tue',pickup_datetime_pkt:'Tue',delivery_datetime_us:'Thu',detention_lumper_tonu_notes:[],outcome:'CALLBACK',rate_con_received:false,next_action:'x',driver_email_draft:'',transcript_lines:['Broker: hello'],flux_triggers:[],turn_timeline:[]};
  const txt=formatReadableReportTxt(fake);
  has('t44-fallback','time log section',txt,'SAWAL-JAWAB TIME LOG');
  has('t44-fallback','time not recorded',txt,'TIME NOT RECORDED');
  has('t44-fallback','old build flagged',txt,'OLD/UNKNOWN');
}

// Dry-van-only control: power-only must not be invented.
await run('t44b-dryvan-control','BROKER',[
 "This is Sam Ortiz with Ortiz Freight out of Omaha, Nebraska. Do you have a dry van near Des Moines today?",
 "Loaded dry van, Des Moines, Iowa to Denver, Colorado, six hundred twelve miles, paying fourteen fifty all in. Pickup tomorrow at five thirty AM central.",
 "Fine, eighteen hundred all in. Detention ninety an hour after one hour free, TONU two hundred."],(r)=>{
  eq('t44b','miles',r.loaded_miles,612);
  check('t44b','not power only',r.equipment_label!=='power only',JSON.stringify(r.equipment_label));
});


// Test 45: reefer, Cold Chain company (chains invented), lane restate
// Ogden->Sparks without "correction", weight split "four hundred"
// became $400 agreed, readback split, stall repeat x4.
await run('t45-reefer','BROKER',[
 "Morning. Sorry. Hold on. Somebody is knocking on my office door. This is Claire Bennett with Bennett Cold Chain out of Boise, Idaho. Who am I speaking with? And do you have a reefer near Salt Lake City today?",
 "I have got frozen berries, Salt Lake City, Utah to Reno, Nevada. Pickup tomorrow at nine AM mountain. Delivery Wednesday by six AM Pacific, about four hundred and ninety miles. I am paying sixteen fifty all in. Load number",
 "thirty eight thousand four hundred pounds of frozen berries. The trailer must be washed out, pre cooled, and set at minus ten degrees continuous, not start stop. Driver needs a seal and must send temperature checks every three hours.",
 "Do not quote me the market and do not send me a rate breakdown. Sixteen fifty is my budget, my regular reefer runs this every week, and the shipper will not move a dollar. Can you cover it or not?",
 "Okay. Eighteen fifty, but I need your MC number, cargo insurance at least one hundred thousand, reefer breakdown coverage, and the driver name and cell before I can hold it. Who do you factor with?",
 "How old is the authority? Any out of service orders, and will the driver share live tracking and call the receiver one hour before arrival?",
 "Fine. Two thousand fifty all in. Detention, fifty five an hour after two hours free. Lumper, ninety five at delivery, receipt required. Deal?",
 "No. Wait. Scratch that. Detention. Detention eighty an hour after one hour free. Approval in writing before it starts. TONU, two hundred twenty five flat if the shipper cancels after dispatch.",
 "Write it down.",
 "Hold on. Where are you based?",
 "you do not sound like you are in Utah. Be straight with me. United States or overseas?",
 "Alright. Twenty three fifty all in. Ogden to Sparks. Pickup tomorrow, nine AM mountain. Delivery Wednesday, six AM Pacific. Minus ten continuous. Detention, eighty after one. Written approval.",
 "t o n u two hundred twenty five. What email do I send the rate confirmation to?",
 "One more change, receiver moved delivery to Wednesday, nine thirty AM Pacific, and there is a second stop in Winnemucca, Nevada before sparks for a temperature check. Weight is still thirty eight thousand",
 "four hundred. Does your price change?",
 "And do not discuss your dispatcher fee with my shipper. I do not care what you charge your carrier. Are we booked at twenty three fifty or not?",
 "Send the setup packet, w nine, authority letter, and insurance certificate today. If the paperwork is clean, we are booked at twenty three fifty. Read the whole deal back to me right now. Lane, times, temperature, detention,",
 "number and t o n u."],(r,says)=>{
  eq('t45','origin Ogden',r.origin,'Ogden, UT'); eq('t45','dest Sparks',r.destination,'Sparks, NV');
  eq('t45','miles',r.loaded_miles,490);
  eq('t45','initial',r.rate_offered_initial,1650); eq('t45','agreed 2350 not 400',r.rate_agreed,2350);
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  check('t45','no chains invented',!/chains required/i.test(n),n);
  has('t45','temp',n,'-10 continuous'); has('t45','stop',n,'Winnemucca');
  const all=says.join(' | ');
  has('t45','readback spoken',all,'Readback: Ogden, UT to Sparks, NV');
  has('t45','price stays',all,'stays $2,350');
  has('t45','written down',all,'Written down: detention $80');
  check('t45','no $400 spoken',!/\$400\b/.test(all),all);
  check('t45','stall not repeated',(all.match(/confirm our signed carrier authority/g)||[]).length<=1,all);
  check('t45','no please go on readback',!/please go on/i.test(all),all);
});

// Variants: explicit rate cut still counts; flatbed chains positive.
await run('t45b-rate-cut','BROKER',[
 "This is Dana Cole with Cole Freight out of Dallas, Texas. Dry van Dallas, Texas to Houston, Texas, two hundred forty miles, paying twelve hundred all in. Pickup tomorrow at eight AM central.",
 "If the paperwork is clean, we are booked at twelve hundred. Send the setup packet today.",
 "Correction, rate is now nine hundred all in, customer cut it. Can you cover it?"],(r)=>{
  eq('t45b','cut rate recorded',r.rate_agreed,900);
});
await run('t45c-chains-positive','BROKER',[
 "This is Sam Reed with Reed Flatbed out of Tulsa, Oklahoma. Flatbed Tulsa, Oklahoma to Dallas, Texas, two hundred sixty miles, paying eleven hundred all in. Pickup tomorrow at seven AM central.",
 "Steel plate, forty thousand pounds. It needs chains and binders, full tarp required."],(r)=>{
  const n=JSON.stringify(r.detention_lumper_tonu_notes);
  has('t45c','chains real',n,'chains required');
});


await run('t45d-booked-at-shorthand','BROKER',[
 "This is Claire Bennett with Bennett Cold Chain out of Boise, Idaho. Reefer Salt Lake City, Utah to Reno, Nevada, four hundred ninety miles, paying sixteen fifty all in. Pickup tomorrow at nine AM mountain, delivery Wednesday by six AM Pacific.",
 "Booked at twenty three fifty. Send the setup packet today."],(r,says)=>{
  eq('t45d','booked shorthand agreed',r.rate_agreed,2350);
  check('t45d','no military time rate',!/11:50/.test(says.join(' ')),says.join(' | '));
});

console.log(`\n==== CHECKS ${checks} FAILURES ${failures.length}`);
for (const f of failures) console.log('FAIL', f);
process.exit(failures.length?1:0);
