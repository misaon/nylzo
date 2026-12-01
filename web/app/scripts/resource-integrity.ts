function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import { createHash } from 'node:crypto';
import path from 'node:path';

import { parse as parseScript } from 'acorn';
import { transform } from 'lightningcss';
import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

type Assets = ReadonlyMap<string, Uint8Array>;
type HtmlNode = DefaultTreeAdapterMap['node'];

interface Source {
  readonly code: string;
  readonly from: string;
  readonly assets: Assets;
}

interface Reference {
  readonly url: string;
  readonly from: string;
  readonly assets: Assets;
}

// Runs before any other resource loads, so a link secret leaves the address bar at once, also on a mangled path (Protocol §4).
export const FRAGMENT_GUARD = String.raw`(()=>{const k=h=>/^#\d/.test(h)||h.length>41,a=p=>p==='/r'||/^\/m\/[\w-]{22}$/.test(p)||p==='/open',{pathname:p,search:s,hash:h}=location,r=a(p);addEventListener('hashchange',()=>{const{pathname:q,search:t,hash:g}=location;if(g!==''&&!a(q)&&k(g))history.replaceState(null,'',q+t)});if(h===''||!(r||k(h)))return;history.replaceState(null,'',p+s);if(!r)return;if(!location.hostname.endsWith('.localhost')&&p!=='/open')try{sessionStorage.setItem('nylzo:dropped:'+(p==='/r'?'r':p.slice(3)),'1')}catch{}let f=h;Object.defineProperty(globalThis,'nylzoFragment',{configurable:true,value:()=>{const t=f;f='';delete globalThis.nylzoFragment;return t}})})()`;

function assetAt({ url, from, assets }: Reference): Uint8Array {
  if (!/^(?:\/assets\/|\.\.?\/)/u.test(url) || /[?#%\\]/u.test(url)) {
    throw new Error(`resource integrity: nonlocal resource ${url} in ${from}`);
  }
  const resolved = path.posix.resolve(path.posix.dirname(from), url);
  const data = assets.get(resolved);
  if (!data || !resolved.startsWith('/assets/')) {
    throw new Error(`resource integrity: missing bundled resource ${url} in ${from}`);
  }
  return data;
}

export function integrity(data: Uint8Array): string {
  return `sha384-${createHash('sha384').update(data).digest('base64')}`;
}

function visitScript(value: unknown, visit: (node: Readonly<Record<string, unknown>>) => void): void {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const child of value) {
      visitScript(child, visit);
    }
    return;
  }
  if (!isObject(value)) {
    return;
  }
  const node = value;
  if (typeof node['type'] === 'string') {
    visit(node);
  }
  for (const child of Object.values(node)) {
    visitScript(child, visit);
  }
}

export function checkScript({ code, from, assets }: Source): void {
  visitScript(parseScript(code, { ecmaVersion: 'latest', sourceType: 'module' }), (node) => {
    if (
      !['ImportDeclaration', 'ImportExpression', 'ExportAllDeclaration', 'ExportNamedDeclaration'].includes(
        String(node['type']),
      )
    ) {
      return;
    }
    const source = node['source'];
    if (!isObject(source)) {
      return;
    }
    let url: unknown;
    if (source['type'] === 'Literal') {
      url = source['value'];
    } else if (
      source['type'] === 'TemplateLiteral' &&
      Array.isArray(source['expressions']) &&
      source['expressions'].length === 0
    ) {
      const quasis: unknown = source['quasis'];
      const first: unknown = Array.isArray(quasis) ? quasis[0] : undefined;
      const value: unknown = isObject(first) ? first['value'] : undefined;
      url = isObject(value) ? value['cooked'] : undefined;
    }
    if (typeof url !== 'string') {
      throw new TypeError(`resource integrity: computed module import in ${from}`);
    }
    assetAt({ url, from, assets });
  });
}

export function checkStyles({ code, from, assets }: Source): void {
  const result = transform({ filename: from, code: Buffer.from(code), analyzeDependencies: true });
  const dependencies = result.dependencies ?? [];
  for (const dependency of dependencies) {
    switch (dependency.type) {
      case 'import': {
        throw new Error(`resource integrity: unbundled CSS import in ${from}`);
      }
      case 'url': {
        assetAt({ url: dependency.url, from, assets });
        break;
      }
      case 'file':
      case 'glob': {
        break;
      }
      default: {
        throw new Error(`resource integrity: unknown CSS dependency in ${from}`);
      }
    }
  }
}

function visitHtml(node: HtmlNode, visit: (element: DefaultTreeAdapterMap['element']) => void): void {
  if ('tagName' in node) {
    visit(node);
    if (node.tagName === 'template' && 'content' in node) {
      visitHtml(node.content, visit);
    }
  }
  if ('childNodes' in node) {
    for (const child of node.childNodes) {
      visitHtml(child, visit);
    }
  }
}

export function secureHtml(html: string, assets: Assets): string {
  const document = parse(html, { scriptingEnabled: false });
  let loadsScripts = false;
  visitHtml(document, (element) => {
    const attributes = new Map(element.attrs.map(({ name, value }) => [name, value]));
    const script = element.tagName === 'script';
    const link = element.tagName === 'link';
    const relationships = attributes.get('rel')?.toLowerCase().split(/\s+/u) ?? [];
    const resource = attributes.get(script ? 'src' : 'href');
    const executableLink =
      link &&
      (relationships.includes('stylesheet') ||
        relationships.includes('modulepreload') ||
        (relationships.includes('preload') && ['script', 'style'].includes(attributes.get('as') ?? '')));
    if (script && !resource && attributes.get('type') !== 'application/ld+json') {
      throw new Error('resource integrity: executable inline scripts and import maps are forbidden');
    }
    if (script || executableLink) {
      if (resource) {
        loadsScripts ||= script;
        const data = assetAt({ url: resource, from: '/index.html', assets });
        element.attrs = element.attrs.filter(({ name }) => name !== 'integrity' && name !== 'crossorigin');
        element.attrs.push({ name: 'integrity', value: integrity(data) }, { name: 'crossorigin', value: 'anonymous' });
      } else if (executableLink) {
        throw new Error('resource integrity: stylesheet or script preload has no URL');
      }
    } else if (element.tagName === 'style') {
      const css = element.childNodes
        .filter((child): child is DefaultTreeAdapterMap['textNode'] => child.nodeName === '#text')
        .map((child) => child.value)
        .join('');
      checkStyles({ code: css, from: '/index.html', assets });
    }
  });
  const root = document.childNodes.find((node) => node.nodeName === 'html');
  const head = root && 'childNodes' in root ? root.childNodes.find((node) => node.nodeName === 'head') : undefined;
  if (!head || !('tagName' in head)) {
    throw new Error('resource integrity: missing document head');
  }
  const scripts = Array.from(assets, ([name, data]) => ({ name, hash: integrity(data) }))
    .filter(({ name }) => name.endsWith('.js'))
    .toSorted((first, second) => first.name.localeCompare(second.name));
  const metadata = Object.fromEntries(scripts.map(({ name, hash }) => [name, hash]));
  const contents = JSON.stringify({ integrity: metadata }).replaceAll('<', String.raw`\u003c`);
  const importMap: DefaultTreeAdapterMap['element'] = {
    nodeName: 'script',
    tagName: 'script',
    namespaceURI: head.namespaceURI,
    attrs: [{ name: 'type', value: 'importmap' }],
    childNodes: [],
    parentNode: head,
  };
  importMap.childNodes.push({ nodeName: '#text', value: contents, parentNode: importMap });
  const charset = head.childNodes.findIndex(
    (node) => 'tagName' in node && node.tagName === 'meta' && node.attrs.some(({ name }) => name === 'charset'),
  );
  const guard: DefaultTreeAdapterMap['element'] = {
    nodeName: 'script',
    tagName: 'script',
    namespaceURI: head.namespaceURI,
    attrs: [],
    childNodes: [],
    parentNode: head,
  };
  guard.childNodes.push({ nodeName: '#text', value: FRAGMENT_GUARD, parentNode: guard });
  head.childNodes.splice(charset + 1, 0, ...(loadsScripts ? [importMap, guard] : [guard]));
  return serialize(document, { scriptingEnabled: false });
}
