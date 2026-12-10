# Smart Invoice — Glosar de Domeniu

Platformă multi-tenant de facturare electronică, gestiune, arhivare documente fiscale și colaborare în timp real cu contabilitatea pentru firme și persoane fizice din România.

## Organizare și Acces

**Tenant**:
O entitate juridică (**PJ**) sau persoană fizică (**PF**) izolată complet ca date, documente, serii de facturare, conexiuni fiscale și setări.
_Avoid_: Firmă generică, cont, workspace

**Cont Utilizator**:
Identitatea autentificată a unei persoane care poate accesa unul sau mai mulți **Tenanți** pe baza unei asocieri active și a unui rol (`admin`, `editor`, `viewer`, `superadmin`).
_Avoid_: Profil, client

**Portal Contabil**:
Spațiul securizat dedicat contabilului unui **Tenant**, accesat prin link unic și PIN, disponibil atât în vedere modernă, cât și în vedere clasică SAGA, din care contabilul consultă și descarcă **Facturi Primite**, **Facturi Emise**, **NIR**-uri și **Extrase de Cont**.
_Avoid_: Pagină publică, dashboard extern

## Documente Fiscale și Bancare

**Factură SPV**:
O factură electronică UBL transmisă sau recepționată prin sistemul național RO e-Factura (**SPV ANAF**), identificată unic prin **Index SPV** și păstrată împreună cu XML-ul original semnat.
_Avoid_: Factură manuală

**Factură Externă**:
O factură sau chitanță fiscală provenită din afara **SPV ANAF** (furnizori intracomunitari sau non-UE precum Google, Meta, OpenAI, AWS, Hetzner, ori documente interne non-SPV), încărcată ca fișier original (PDF, XML sau imagine) și inclusă integral în calculul lunar și în **Portalul Contabil**.
_Avoid_: Factură improvizată, ciornă

**Factură Emisă**:
Document fiscal de vânzare emis de **Tenant** către un **Partener** direct din platformă, ce poate fi transmis ulterior în **SPV ANAF**.
_Avoid_: Factură de intrare

**Factură Proformă**:
Document comercial premergător vânzării care nu produce efecte fiscale sau obligație de transmitere în **SPV ANAF** până la convertirea sa într-o **Factură Emisă**.
_Avoid_: Factură ciornă, deviz

**Factură Storno**:
**Factură Emisă** cu cantități și valori negative care anulează total sau parțial o **Factură Emisă** anterioară, purtând referința fiscală obligatorie la documentul inițial în **SPV ANAF**.
_Avoid_: Anulare simplă, retur nefacturat

**Aviz de Însoțire**:
Documentul comercial și logistic care însoțește marfa pe timpul transportului, cu sau fără prețuri afișate, și poate fi facturat ulterior individual sau cumulat într-o **Factură Emisă**.
_Avoid_: NIR, proformă

**Chitanță**:
Documentul fiscal justificativ care atestă încasarea în numerar a contravalorii totale sau parțiale a unei **Facturi Emise** și se înregistrează automat în **Registrul de Casă**.
_Avoid_: Extras de cont, ordin de plată

**Registru de Casă**:
Evidența cronologică zilnică și lunară a încasărilor și plăților în numerar ale unui **Tenant**, pe fiecare monedă, pornind de la soldul inițial până la soldul final.
_Avoid_: Evidență bancă

**Tarif Abonament**:
Configurația contractuală per **Partener** și serviciu (denumire serviciu, cantitate, U.M., tarif unitar în `EUR`/`RON`/`USD`, monedă de facturare, cotă TVA și perioadă de facturare) păstrată în pagina **Tarife Abonamente**, care constituie baza unică de calcul la emiterea **Facturilor Emise**, a **Abonamentelor Recurente** și a **Facturilor Proforme**.
_Avoid_: Preț hardcodat, tarif ghicit din istoric

**Abonament Recurent**:
Șablon activ de facturare periodică prin care un **Tenant** generează automat, la scadența stabilită, o **Factură Emisă** sau o **Factură Proformă** către un **Partener**, cu conversie opțională la **Echivalent RON BNR** al zilei.
_Avoid_: Linie salvată

**Încasare Parțială**:
Tranșă bănească (prin bancă, numerar, card sau compensare) care stinge o parte dintr-o **Factură Emisă** sau o **Factură SPV** de furnizor, lăsând vizibil restul rămas de încasat ori de plată.
_Avoid_: Reducere comercială

**Bon Fiscal cu CUI**:
Bon emis de casa de marcat la achiziții curente (combustibil, protocol, deplasări) pe care este înscris codul fiscal al **Tenantului** cumpărător, permițând deducerea TVA și preluarea în SAGA și în **Portalul Contabil**.
_Avoid_: Factură SPV

**Notificare RO e-Transport**:
Declarația electronică transmisă de **Tenant** în sistemul național RO e-Transport pentru obținerea și confirmarea codului unic **UIT** aferent transportului rutier de bunuri.
_Avoid_: Aviz simplu

**Re-Factură**:
Factură de vânzare generată pornind de la cheltuieli recepționate pe **Facturi SPV**, **Facturi Externe** sau **NIR**-uri, cu sau fără adaos comercial, către un **Partener** beneficiar.
_Avoid_: Storno

**Extras de Cont**:
Document bancar oficial (PDF, CSV, MT940, CAMT.053 XML sau XLSX) aferent unui cont IBAN și unei luni contabile a **Tenantului**, încărcat în arhivă și pus automat la dispoziția contabilului în **Portalul Contabil**.
_Avoid_: Chitanță, ordin de plată

## Gestiune și Valută

**Gestiune**:
Locație fizică sau contabilă (depozit, punct de lucru, autoutilitară) aparținând unui **Tenant**, în care se urmăresc distinct stocurile cantitativ-valorice.
_Avoid_: Centru de cost

**Notă de Transfer**:
Documentul intern de gestiune prin care stocurile sunt mutate dintr-o **Gestiune** sursă într-o **Gestiune** destinație ale aceluiași **Tenant**.
_Avoid_: Bon de consum, NIR

**Proces-Verbal de Inventar**:
Documentul de regularizare a stocurilor unei **Gestiuni**, care compară stocul scriptic cu stocul faptic numărat și consemnează plusurile și minusurile de inventar.
_Avoid_: Listă produse

**NIR** *(Notă de Intrare Recepție)*:
Documentul de gestiune care atestă recepția cantitativă și valorică în stoc a mărfurilor sau materialelor de pe o **Factură SPV** sau **Factură Externă** de achiziție.
_Avoid_: Aviz

**Deviz**:
Document tehnico-financiar care grupează materialele și manopera aferente unei lucrări și stă la baza emiterii unei **Facturi Emise** sau a unui **Bon de Consum**.
_Avoid_: Ofertă simplă

**Bon de Consum**:
Documentul intern de scădere din gestiune a materialelor utilizate într-o lucrare sau pe un **Deviz**.
_Avoid_: Factură de ieșire

**Echivalent RON BNR**:
Valoarea în lei calculată prin convertirea sumelor exprimate în valută (`EUR`, `USD`, `GBP`, `CHF`) la cursul oficial de referință al Băncii Naționale a României, utilizată pentru totalurile lunare și rapoartele consolidate.
_Avoid_: Curs estimat manual

## Automatizări Smart, Conformitate și Self-Service

**Detector Documente Lipsă Bancă**:
Modulul care compară automat toate plățile comerciale din **Extrasele de Cont** (plăți cu cardul și ordine de plată, excluzând comisioanele bancare, taxele la buget, salariile și transferurile interne) cu **Facturile SPV**, **Facturile Externe** și **Bonurile Fiscale cu CUI**, evidențiind tranzacțiile fără document justificativ atașat înainte de închiderea de lună.
_Avoid_: Reconciliere manuală în Excel

**Radar TVA & Cash-Flow**:
Tabloul predictiv pe `30` / `60` zile care calculează în timp real balanța de TVA a lunii (TVA colectat minus TVA deductibil din **Facturi SPV** și **Bonuri Fiscale cu CUI**, cu scadența pe data de `25`) și proiectează lichiditatea liberă combinând soldul bancar live PSD2, **Tarifele Abonament** active, creanțele neîncasate și datoriile către furnizori.
_Avoid_: Raport static istoric

**Portal Client Self-Service**:
Spațiul extern securizat printr-un token criptografic unic per client (`/portal-client/:token`), din care un client își consultă singur **Facturile Emise**, **Facturile Proforme**, **Tarifele Abonament** active și istoricul plăților, descarcă PDF / XML e-Factura și achită pe loc prin cod QR bancar RoPay / EPC sau card Stripe.
_Avoid_: Portal Contabil, cont de utilizator intern

**Radar Risc Fiscal Parteneri ANAF**:
Verificatorul automat în registrele publice ANAF (`PlatitorTvaRest v9`) care monitorizează starea fiscală a furnizorilor și clienților (inactivitate fiscală, radiere, cod TVA anulat, TVA la încasare, Split TVA) și emite alerte în clopoțel când apar **Facturi SPV** de la furnizori cu risc de nedeductibilitate.
_Avoid_: Căutare manuală CUI

**Notificare Facturare WhatsApp**:
Mesajul pre-completat sau transmis direct prin API către numărul de WhatsApp al clientului, conținând sumarul unei **Facturi Emise**, al unei **Facturi Proforme** sau un memento de scadență împreună cu linkul securizat către **Portalul Client Self-Service**.
_Avoid_: Mesaj nesecurizat fără link de descărcare/plată

**Act Adițional Tarif Abonament**:
Documentul contractual oficial (`type = act_aditional` în **Biblioteca de Contracte**) generat în 1 click la modificarea cantității sau prețului unui **Tarif Abonament**, pre-completat comparativ (valori anterioare vs. valori noi) și randat ca PDF A4 gata de semnare.
_Avoid_: Modificare verbală fără act adițional

**Închidere de Lună & Dosar Contabil**:
Procesul automatizat de verificare pe 5 axe a unei luni contabile (`YYYY-MM`) — continuitatea soldurilor din **Extrasele de Cont**, plățile fără document din **Detector Documente Lipsă Bancă**, validarea în SPV a **Facturilor Emise**, cursurile BNR pe **Facturile Externe** și rezumatul SAGA — finalizat prin exportul 1-click al arhivei ZIP structurate pe foldere și al borderoului Excel multi-foaie.
_Avoid_: Predare manuală fragmentată pe email

**Watchdog Termen Legal 5 Zile e-Factura SPV**:
Monitorul de conformitate care urmărește termenul legal de `5` zile calendaristice de la emitere pentru transmiterea în ANAF SPV a **Facturilor Emise** către parteneri din România, semnalând în clopoțel documentele cu eroare, care expiră azi sau au termenul depășit și permițând transmiterea lor în lot.
_Avoid_: Verificare manuală a statusului SPV

**Recuperare Creanțe, Confirmare Sold & Somație de Plată**:
Fluxul comercial B2B corelat live cu încasările din **Extrasele de Cont** PSD2, care clasifică soldurile neîncasate pe trepte de întârziere și generează PDF-urile comerciale ale firmei (**Extras / Confirmare de Sold Client** și **Notificare / Somație Comercială de Plată** cu cod QR EPC / RoPay și referință la contractul din **Biblioteca de Contracte**).
_Avoid_: Somație trimisă unui client care a achitat deja în bancă

**P&L Managerial Live (Mini-CFO)**:
Tabloul financiar în timp real care consolidează în **Echivalent RON BNR** veniturile nete din **Facturi Emise**, **MRR / ARR** din **Tarifele Abonament** active și cheltuielile operaționale (**Facturi SPV**, **Facturi Externe**, **Bonuri Fiscale cu CUI** și comisioane bancare), alături de **Scorul Vitezei de Plată per Client** și **Detectorul de Scumpiri Furnizori**.
_Avoid_: Balanță contabilă statică întârziată

**Inbox Email Facturi Externe (IMAP → PSD2)**:
Conectorul securizat `IMAP4rev1` peste TLS (și parserul MIME `.eml` / `.pdf`) care preia automat **Facturile Externe** din căsuța de email dedicată, calculează **Echivalentul RON BNR** și le cuplează automat cu tranzacțiile de card din **Extrasele de Cont** PSD2.
_Avoid_: Descărcare și atașare manuală pentru fiecare abonament SaaS extern

**Lot Plăți Furnizori & Scut Anti-Fraudă IBAN**:
Generatorul de fișiere de plăți multiple (`ISO 20022 pain.001.001.03 XML` și `CSV` optimizat pentru **UniCredit BusinessNet** și băncile din România) protejat prin validare `ISO 13616 Mod-97` și prin compararea IBAN-ului de pe **Factura SPV** cu contul IBAN istoric în care furnizorul a fost plătit anterior în bancă (**IBAN Spoofing Guard**).
_Avoid_: Copiere manuală a IBAN-urilor în internet banking fără verificarea schimbării contului

**Scanare AI OCR Bon / Factură & Cuplare POS**:
Fluxul mobil și desktop prin care o fotografie făcută cu camera telefonului sau un fișier PDF este extras automat cu AI multimodal (comerciant, CUI furnizor separat de CUI cumpărător, dată, total, TVA, categorie fiscală), salvat ca **Bon Fiscal cu CUI** sau **Factură Externă** și cuplat în 1 tap cu tranzacția de card POS din **Extrasul de Cont** PSD2.
_Avoid_: Transcriere manuală a bonurilor de combustibil sau protocol

**Reconciliere Multi-Factură & Diferențe Curs BNR (Cont 665 / 765)**:
Motorul contabil care detectează atât ordinele de plată grupate (`1` tranzacție bancară care stinge `2..6` facturi ale aceluiași **Partener**), cât și diferențele de curs valutar BNR dintre data emiterii facturii și data decontării bancare, clasificându-le conform OMFP 1802 pe conturile SAGA **`765`** (*Venituri din diferențe de curs valutar*) și **`665`** (*Cheltuieli din diferențe de curs valutar*).
_Avoid_: Facturi rămase deschise din cauza câtorva lei diferență de curs BNR

**Apple Passkey Biometric & Roluri Granulare Echipă**:
Autentificarea criptografică FIDO2 / WebAuthn fără parolă (**Face ID** pe iPhone/iPad și **Touch ID** pe Mac) combinată cu controlul accesului per **Tenant** pe `4` profiluri operaționale (`admin`, `facturare` fără solduri bancare & P&L, `gestiune` fără solduri bancare & P&L, `contabil` citire & export complet).
_Avoid_: Partajarea aceleiași parole de administrator cu toți colegii



