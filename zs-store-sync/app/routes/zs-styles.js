// ─────────────────────────────────────────────────────────────────────────────
//  ZS Store Sync & Backup — Brand design tokens
//  Palette:  #86654F (clay)   #BFA28C (camel)   #F3E4C9 (cream)   #BABF94 (sage)
//  Camel and sage are for fills, borders and text on the dark brown only: as
//  text on a light background they are too pale to read.
//  These CSS custom properties are shared across every page of the app.
// ─────────────────────────────────────────────────────────────────────────────
export const brandStyles = `
  /* Links inside text. :where() keeps this weaker than every button class, so a
     link styled as a button keeps its own colour. */
  :where(.zs-root a){color:#6E5240;}
  .zs-btn.zs-btn-ghost{background:var(--zs-cream-soft,#fff);color:var(--zs-clay-deep);border:1px solid var(--zs-border);}
  .zs-root {
    /* ── Core palette ── */
    --zs-clay:        #86654F;   /* buttons and small labels: white on it, or it on white, is 4.5:1 or better */
    --zs-clay-deep:   #6E5240;   /* hovers, and text on soft fills */
    --zs-camel:       #BFA28C;   /* soft camel                 */
    --zs-cream:       #F3E4C9;   /* light cream                */
    --zs-cream-soft:  #FAF3E6;   /* even lighter cream wash    */
    --zs-sage:        #BABF94;   /* muted sage green           */
    --zs-sage-deep:   #5F6640;   /* deeper sage for text       */

    /* ── Semantic roles (mapped from palette) ── */
    --zs-dark:        #3A3128;   /* near-black warm espresso   */
    --zs-dark-2:      #4A4034;   /* secondary dark             */
    --zs-bg:          #FBF7EF;   /* page background            */
    --zs-white:       #FFFFFF;   /* cards / panels             */
    --zs-border:      #ECE3D4;   /* hairline borders           */
    --zs-muted:       #706455;   /* muted body text (4.5:1 on every light fill) */

    /* ── Soft accent fills (icon tiles etc.) ── */
    --zs-clay-soft:   #F1E7DD;
    --zs-camel-soft:  #F4EADE;
    --zs-cream-tint:  #FBF1DD;
    --zs-sage-soft:   #EDF0DD;

    /* gradient used on accents / progress bars */
    --zs-grad:        linear-gradient(135deg, var(--zs-clay), var(--zs-sage));
    --zs-grad-warm:   linear-gradient(135deg, var(--zs-clay), var(--zs-camel));
  }

  /* page background lives on the body wrapper */
  .zs-section-wrap { background: var(--zs-bg); }
`;
