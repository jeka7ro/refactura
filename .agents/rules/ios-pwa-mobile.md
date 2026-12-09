# iOS 26 & iPhone 17 Pro Max PWA / Mobile Native Discipline (`joe-bell/skills` + `emilkowalski/skills`)

Pentru orice creare, modificare sau audit de layout mobil, iOS Safari, Home Screen Web App (PWA), bare plutitoare, filtre mobile sau vizualizatoare PDF pe telefon, încarcă și aplică obligatoriu:
- `.agents/skills/apple-web-app/SKILL.md` (`joe-bell/skills`) împreună cu referințele relevante din `.agents/skills/apple-web-app/references/`:
  - `ios-26-notes.md` (bug-urile WebKit din iOS 26.x: `100dvh` bottom gap, `WebKit 301994` safe-area regression, `LocalFrameView::fixedContainerEdges` status-bar sampling, `overscroll-behavior` în stylesheet)
  - `ios-devices.md` (dimensiuni reale viewport/inset, inclusiv **iPhone 16/17 Pro Max `440 × 956pt @ 3x`**, `safe-area-inset-top: 62pt`, `safe-area-inset-bottom: 34pt`)
  - `theme-color-and-status-bar.md` (`apple-mobile-web-app-status-bar-style="black-translucent"`, dual `<meta name="theme-color">`, edge strips fără suprapunere peste chrome)
  - `layout-and-touch.md` și `tailwind-css-v4.md` (`@custom-variant standalone`, oglindire `--safe-area-inset-*`, `16px` pe `<input>` mobil, `-webkit-tap-highlight-color: transparent`)
- `.agents/skills/mobile-native/SKILL.md` (`emilkowalski/skills`) pentru ergonomie tactilă nativă (`touch-action: manipulation`, `user-select: none` pe chrome, animații GPU `transform`/`opacity`, `44pt` hit targets).

## Reguli invariante obligatorii pentru Mobil & iOS PWA (și reutilizabile la toți clienții)

1. **Izolare totală față de Desktop (`>= 768px`):**
   - Orice optimizare pentru mobil/PWA trebuie izolată strict sub `768px` (`md:hidden`, `max-md:`, `@media (max-width: 767px)`, `useIsMobile()`), astfel încât versiunea Desktop (`>= 768px`) să rămână **100% neschimbată**.
2. **Head & Manifest edge-to-edge (`black-translucent`):**
   - Păstrează `viewport-fit=cover`, `<meta name="apple-mobile-web-app-capable" content="yes" />` și `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />` (`default` sau `black` dezactivează desenarea sub status bar și forțează `env(safe-area-inset-top)` la `0px`).
   - Păstrează `"display": "standalone"`, `"id": "/"` și `"scope": "/"` în `manifest.json` + `<meta name="theme-color">` dual (`light` / `dark`) sincronizat cu `<body>`. Colorează `<body>` (nu `<html>` diferit de `<body>`, pentru a evita linia reziduală de `1px` din iOS 26).
3. **Antetul superior (`<header>`) sub zona de blur progresiv din iOS 26 (`78pt` pe iPhone 17 Pro Max):**
   - În iOS 26 standalone PWA, status bar-ul aplică un blur progresiv nativ până la `~75–76pt` pe iPhone 17 Pro Max (`62pt` Dynamic Island + `~14pt` fade).
   - Scutul de safe-area de sus (`status-blur`) trebuie limitat strict la `height: env(safe-area-inset-top, 0px)` cu mască de fade (`mask-image: linear-gradient(to bottom, #000 68%, transparent 100%)`), **fără să depășească `safe-area-inset-top` și fără să atingă `<header>`**.
   - În standalone PWA (`< 768px`), poziționează `<header>` la `top: calc(env(safe-area-inset-top, 0px) + 16px)` (`78pt` pe iPhone 17 Pro Max; `10px` în browser când inset-ul este `0px`; `14px` / `md:top-3.5` pe Desktop). Formula rămâne sigură și când `env(safe-area-inset-top)` este `0px` (`WebKit 301994`).
4. **Eliminarea benzii moarte de `62pt` (`100dvh` WebKit bug) și bara plutitoare de jos la `16pt` de marginea ecranului:**
   - Nu folosi `100dvh` pe containerul rădăcină în standalone PWA pe iOS (`100dvh` scurtează înălțimea cu `59–62pt` în iOS 26.0 / WebClips existente). Folosește `.app-shell-height` (`100vh` în standalone + sonda `pwaBottomProbeRef` → `--ios-pwa-chin-fix`).
   - Bara de navigare inferioară pe mobil trebuie să fie o capsulă plutitoare Apple Liquid Glass detașată de margini (`rounded-full`, 4 taburi esențiale: `Acasă · Facturi · Extrase · Meniu`), poziționată jos chiar deasupra Home Indicator-ului (`bottom: calc(max(10px, env(safe-area-inset-bottom, 0px) - 18px) - var(--ios-pwa-chin-fix, 0px))` → `~16pt` de marginea fizică), cu auto-hide la scroll în jos și reapariție la scroll în sus exclusiv prin `transform-gpu` + `transition-[transform,opacity]`.
5. **Ergonomie conținut mobil (Fără dubluri, filtre aerisite, PDF Retina `<canvas>` pe primul ecran):**
   - Nu afișa pe mobil subtitluri cu contoare (`84 documente`) dacă numărul apare deja în cardul KPI imediat următor.
   - Pe mobil, pune bara de căutare comodă pe toată lățimea pe Rândul 1 (`h-[38px]`, `font-size: 16px`) și grupează filtrele secundare (`Perioadă`, `Stare`, `Sursă`, `Valută` etc.) în liste derulante (`Select`) compacte pe Rândul 2.
   - În paginile de detaliu document/factură pe mobil, rezumă metadatele și butoanele circulare icon-only într-un singur card compact (`~140–170px`), astfel încât PDF-ul randat nativ pe `<canvas>` Retina (`pdfjs-dist`, `MobilePdfCanvasViewer.tsx`, niciodată `<iframe>` nativ WebKit pe mobil) să fie vizibil imediat pe primul ecran.
