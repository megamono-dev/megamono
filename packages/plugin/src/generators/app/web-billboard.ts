import type { ResolvedWebStyling } from '../../lib/web-styling';

export interface BillboardOptions {
  readonly workspaceName: string;
  readonly surfaces: readonly string[];
  readonly services: readonly string[];
  readonly commands: readonly string[];
}

const sans = '"Helvetica Neue", Helvetica, Arial, system-ui, sans-serif';
const mono = '"SFMono-Regular", Consolas, "Liberation Mono", monospace';

// Keep the visual contract shared; each renderer emits application-owned code.
// Explicit CSS units also avoid framework-specific spacing/token interpretation.
// StyleX requires longhands for backgrounds and border sides.
const styles = {
  main: {
    minHeight: '100vh',
    backgroundColor: '#000000',
    color: '#ffffff',
    fontFamily: sans,
    fontWeight: 'normal',
    lineHeight: '1.5',
    paddingLeft: '9px',
    boxSizing: 'border-box',
  },
  edge: {
    position: 'fixed',
    top: '0px',
    bottom: '0px',
    left: '0px',
    width: '9px',
    display: 'grid',
    gridTemplateRows: 'repeat(3, 1fr)',
    zIndex: '1',
    pointerEvents: 'none',
  },
  blue: { backgroundColor: '#0066ff' },
  yellow: { backgroundColor: '#ffe600' },
  red: { backgroundColor: '#ff2a00' },
  container: {
    maxWidth: '1440px',
    margin: '0px auto',
    padding: '32px clamp(20px, 5vw, 80px) 40px',
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '16px',
  },
  wordmark: {
    color: '#ffffff',
    fontSize: '22px',
    fontWeight: 'bold',
    letterSpacing: '-0.04em',
    textDecoration: 'none',
    padding: '4px 0px',
  },
  eyebrow: {
    color: '#a3a3a3',
    fontFamily: mono,
    fontSize: '12px',
    lineHeight: '1.5',
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
  },
  hero: { padding: 'clamp(80px, 12vw, 160px) 0px 0px' },
  title: {
    maxWidth: '1120px',
    margin: '0px',
    fontSize: 'clamp(48px, 8vw, 120px)',
    fontWeight: 'bold',
    lineHeight: '0.94',
    letterSpacing: '-0.055em',
    overflowWrap: 'anywhere',
  },
  lede: {
    maxWidth: '760px',
    margin: '32px 0px',
    color: '#b3b3b3',
    fontSize: 'clamp(20px, 2.5vw, 28px)',
    lineHeight: '1.4',
  },
  section: {
    marginTop: 'clamp(80px, 10vw, 144px)',
    paddingTop: '28px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: '#333333',
  },
  sectionHeader: {
    display: 'grid',
    gridTemplateColumns: '20px minmax(0, 1fr)',
    alignItems: 'baseline',
    gap: '16px',
    marginBottom: '32px',
  },
  ordinal: { color: '#a3a3a3', fontFamily: mono, fontSize: '13px' },
  sectionTitle: {
    margin: '0px',
    fontSize: 'clamp(28px, 4vw, 48px)',
    fontWeight: 'bold',
    lineHeight: '1.08',
    letterSpacing: '-0.04em',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
    gap: '24px',
  },
  item: {
    display: 'block',
    padding: '20px 0px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: '#333333',
    fontSize: '24px',
    letterSpacing: '-0.025em',
  },
  muted: {
    maxWidth: '760px',
    margin: '0px',
    color: '#a3a3a3',
    fontSize: '18px',
    lineHeight: '1.6',
  },
  commands: { display: 'grid', marginTop: '32px', minWidth: '0px' },
  command: {
    display: 'block',
    overflowX: 'auto',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: '#333333',
    padding: '20px 0px',
    color: '#ffffff',
    fontFamily: mono,
    fontSize: 'clamp(12px, 1.5vw, 16px)',
    lineHeight: '1.6',
    whiteSpace: 'pre',
  },
  tool: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: '#333333',
    padding: '24px 0px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: '20px',
    minWidth: '0px',
  },
  toolTitle: {
    margin: '0px',
    fontSize: '24px',
    fontWeight: 'bold',
    lineHeight: '1.2',
    letterSpacing: '-0.025em',
  },
  link: {
    display: 'inline-flex',
    width: 'fit-content',
    padding: '4px 0px',
    color: '#ffffff',
    fontSize: '16px',
    lineHeight: '1.5',
    textDecoration: 'underline',
    textUnderlineOffset: '6px',
  },
  footer: {
    marginTop: 'clamp(80px, 10vw, 144px)',
    paddingTop: '24px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: '#333333',
    color: '#a3a3a3',
    fontFamily: mono,
    fontSize: '12px',
    lineHeight: '1.6',
  },
} as const;

type StyleName = keyof typeof styles;
type Classes = Record<StyleName, string>;

function data(options: BillboardOptions): string {
  return `const commands = ${JSON.stringify(options.commands)};
const surfaces: string[] = ${JSON.stringify(options.surfaces)};
const services: string[] = ${JSON.stringify(options.services)};
const tools = [
  ['Megamono', 'https://megamono.com', 'Explore Megamono', 'Give people and agents the same map of your repository.'],
  ['Playstack', 'https://playstack.dev', 'Explore Playstack', 'Build product capabilities on a shared application foundation.'],
  ['Springbar', 'https://springbar.app', 'Explore Springbar', 'Run your applications and services together locally.'],
  ['Commune Software', 'https://www.commune.software', 'Visit Commune Software', 'Explore the family of tools behind this workspace.'],
] as const;`;
}

function semanticMarkup(options: BillboardOptions, classes: Classes): string {
  const attribute = (name: StyleName) => `className={${classes[name]}}`;
  const sectionHeading = (ordinal: string, title: string) =>
    `<div ${attribute('sectionHeader')}><span ${attribute('ordinal')} aria-hidden="true">${ordinal}</span><h2 ${attribute('sectionTitle')}>${title}</h2></div>`;
  return `<>
      <Head><title>{${JSON.stringify(`${options.workspaceName} · Built with Megamono`)}}</title></Head>
      <main ${attribute('main')}>
        <div ${attribute('edge')} aria-hidden="true"><span ${attribute('blue')} /><span ${attribute('yellow')} /><span ${attribute('red')} /></div>
        <div ${attribute('container')}>
          <header ${attribute('header')}><a ${attribute('wordmark')} href="https://megamono.com">Megamono</a><span ${attribute('eyebrow')}>Commune development tools</span></header>
          <div ${attribute('hero')}>
            <h1 ${attribute('title')}>{${JSON.stringify(`${options.workspaceName} is ready to build.`)}}</h1>
            <p ${attribute('lede')}>Megamono prepared this workspace so people and agents can build against the same architecture.</p>
            <a ${attribute('link')} href="https://megamono.com/docs">Start with the documentation</a>
          </div>
          <section ${attribute('section')}>
            ${sectionHeading('01', 'Generated surfaces')}
            <div ${attribute('grid')}>{surfaces.map((surface) => <span ${attribute('item')} key={surface}>{surface}</span>)}</div>
          </section>
          <section ${attribute('section')}>
            ${sectionHeading('02', 'Requested services')}
            <div ${attribute('grid')}>{(services.length ? services : ['None requested']).map((service) => <span ${attribute('item')} key={service}>{service}</span>)}</div>
          </section>
          <section ${attribute('section')}>
            ${sectionHeading('03', 'How to use Megamono')}
            <p ${attribute('muted')}>Keep applications thin composition roots, place reusable behavior in tagged libraries, and capture durable intent in docs.</p>
            <div ${attribute('commands')}>{commands.map((command) => <code ${attribute('command')} key={command}>{command}</code>)}</div>
          </section>
          <section ${attribute('section')}>
            ${sectionHeading('04', 'Keep building with Commune')}
            <div ${attribute('grid')}>{tools.map(([name, href, label, description]) => <article ${attribute('tool')} key={name}><h3 ${attribute('toolTitle')}>{name}</h3><p ${attribute('muted')}>{description}</p><a ${attribute('link')} href={href} target="_blank" rel="noreferrer">{label}</a></article>)}</div>
          </section>
          <footer ${attribute('footer')}>This page belongs to your application. Make it your own.</footer>
        </div>
      </main>
    </>`;
}

function classes(expression: (name: StyleName) => string): Classes {
  return Object.fromEntries(
    (Object.keys(styles) as StyleName[]).map((name) => [
      name,
      expression(name),
    ]),
  ) as Classes;
}

const moduleClasses = classes((name) => `styles.${name}`);
const objectStyles = () => JSON.stringify(styles, null, 2);

function cssModulesSource(options: BillboardOptions): string {
  return `import Head from 'next/head';
import styles from './index.module.css';

${data(options)}

export default function Index() {
  return (${semanticMarkup(options, moduleClasses)});
}
`;
}

function chakraSource(options: BillboardOptions): string {
  // Use Chakra's semantic factory elements so this remains a real Chakra
  // renderer, with the same HTML and visual values as the other starters.
  const markup = semanticMarkup(options, moduleClasses)
    .replaceAll('className=', 'css=')
    .replace(
      /<(\/?)(main|div|header|span|h1|h2|h3|p|section|article|footer|code|a)(?=[\s>])/g,
      '<$1chakra.$2',
    );
  return `import { chakra } from '@chakra-ui/react';
import Head from 'next/head';

${data(options)}
const styles = ${objectStyles()} as const;

export default function Index() {
  return (${markup});
}
`;
}

function emotionSource(options: BillboardOptions): string {
  return `/** @jsxImportSource @emotion/react */
import { css } from '@emotion/react';
import Head from 'next/head';

${data(options)}
const styles = Object.fromEntries(Object.entries(${objectStyles()} as const).map(([name, value]) => [name, css(value)])) as Record<string, ReturnType<typeof css>>;

export default function Index() {
  return (${semanticMarkup(options, moduleClasses).replaceAll('className=', 'css=')});
}
`;
}

function stylexSource(options: BillboardOptions): string {
  return `import * as stylex from '@stylexjs/stylex';
import Head from 'next/head';

${data(options)}
const styles = stylex.create(${objectStyles()});

export default function Index() {
  return (${semanticMarkup(
    options,
    classes((name) => `stylex.props(styles.${name}).className`),
  )});
}
`;
}

function pandaSource(options: BillboardOptions): string {
  return `import Head from 'next/head';
import { css } from '../../styled-system/css';

${data(options)}
const styles = {
${Object.entries(styles)
  .map(([name, value]) => `  ${name}: css(${JSON.stringify(value)}),`)
  .join('\n')}
};

export default function Index() {
  return (${semanticMarkup(options, moduleClasses)});
}
`;
}

function inlineSource(options: BillboardOptions): string {
  return `import Head from 'next/head';
import type { CSSProperties } from 'react';

${data(options)}
const styles = ${objectStyles()} satisfies Record<string, CSSProperties>;

export default function Index() {
  return (${semanticMarkup(options, moduleClasses).replaceAll('className=', 'style=')});
}
`;
}

function tailwindSource(options: BillboardOptions): string {
  // Arbitrary properties preserve the exact shared design values, without
  // depending on a consumer's Tailwind theme or spacing scale.
  const tailwindClasses = classes((name) =>
    JSON.stringify(
      Object.entries(styles[name])
        .map(([property, value]) => {
          const cssProperty = property.replace(
            /[A-Z]/g,
            (letter) => `-${letter.toLowerCase()}`,
          );
          // Tailwind uses underscores for spaces in arbitrary values.
          return `[${cssProperty}:${value.replaceAll('"', "'").replaceAll(' ', '_')}]`;
        })
        .join(' '),
    ),
  );
  return `import Head from 'next/head';

${data(options)}

export default function Index() {
  return (${semanticMarkup(options, tailwindClasses)});
}
`;
}

export function billboardSource(
  options: BillboardOptions,
  styling: ResolvedWebStyling,
): string {
  if (styling === 'chakra') return chakraSource(options);
  if (styling === 'emotion') return emotionSource(options);
  if (styling === 'tailwind') return tailwindSource(options);
  if (styling === 'panda') return pandaSource(options);
  if (styling === 'stylex') return stylexSource(options);
  if (styling === 'inline') return inlineSource(options);
  return cssModulesSource(options);
}

export function billboardCss(): string {
  return `${Object.entries(styles)
    .map(
      ([name, declarations]) =>
        `.${name} { ${Object.entries(declarations)
          .map(
            ([property, value]) =>
              `${property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}: ${value};`,
          )
          .join(' ')} }`,
    )
    .join('\n')}\n`;
}

export function billboardGlobalCss(): string {
  return `html, body { margin: 0; background: #000000; color: #ffffff; color-scheme: dark; }
html { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
* { box-sizing: border-box; }
::selection { background: #ffffff; color: #000000; }
`;
}
