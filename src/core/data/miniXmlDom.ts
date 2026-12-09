// src/core/data/miniXmlDom.ts
// 零依赖极简安全 XML DOM：为 TTML 解析提供所需 DOM 子集，Fail-Closed 拒绝 XXE 与超限载荷。
import { FoliaContractError } from '../kernel/index.ts';

const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 64;
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const BASE_NAMESPACES: Readonly<Record<string, string>> = Object.freeze({ xml: XML_NS, xmlns: XMLNS_NS });
const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" });

export interface MiniXmlAttribute {
    readonly name: string;
    readonly nodeName: string;
    readonly localName: string;
    readonly prefix: string | null;
    readonly namespaceURI: string | null;
    readonly value: string;
}

export interface MiniXmlText {
    readonly nodeType: 3;
    readonly nodeName: '#text';
    readonly localName: null;
    parent: MiniXmlElement | null;
    textContent: string;
}

export interface MiniXmlElement {
    readonly nodeType: 1;
    readonly nodeName: string;
    readonly tagName: string;
    readonly localName: string;
    readonly prefix: string | null;
    readonly namespaceURI: string | null;
    parent: MiniXmlElement | null;
    readonly attributes: MiniXmlAttribute[];
    readonly childNodes: MiniXmlNode[];
    hasAttributes(): boolean;
    getAttribute(name: string): string | null;
    getAttributeNS(namespaceURI: string | null, localName: string): string | null;
    setAttribute(name: string, value: string): void;
    setAttributeNS(namespaceURI: string | null, qualifiedName: string, value: string): void;
    getElementsByTagName(name: string): MiniXmlElement[];
    getElementsByTagNameNS(namespaceURI: string | null, localName: string): MiniXmlElement[];
    textContent: string;
}

export interface MiniXmlDocument {
    documentElement: MiniXmlElement | null;
    getElementsByTagName(name: string): MiniXmlElement[];
    getElementsByTagNameNS(namespaceURI: string | null, localName: string): MiniXmlElement[];
}

export interface MiniXmlDomParser {
    parseFromString(source: string, mimeType?: string): MiniXmlDocument;
}

export type MiniXmlNode = MiniXmlElement | MiniXmlText;

const fail = (code: 'PARSE_ERROR' | 'PAYLOAD_TOO_LARGE' | 'DEPTH_EXCEEDED', field: string, message: string): never => {
    throw new FoliaContractError({ code, field, message });
};
const isWhitespace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
const isNameStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
const isNameChar = (ch: string): boolean => /[A-Za-z0-9_.:-]/.test(ch);

function decodeEntityBody(body: string): string | null {
    const hex = body.startsWith('#x') || body.startsWith('#X');
    if (hex || body.startsWith('#')) {
        const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
    }
    return NAMED_ENTITIES[body] ?? null;
}

// 单遍反转义：实体替换结果不回头再扫，`&#38;lt;` 解出 `&lt;` 而不是 `<`。
function decodeEntities(text: string): string {
    if (!text.includes('&')) return text;
    let output = '';
    let cursor = 0;
    for (;;) {
        const amp = text.indexOf('&', cursor);
        if (amp === -1) return output + text.slice(cursor);
        const semi = text.indexOf(';', amp + 1);
        if (semi === -1) return output + text.slice(cursor);
        const decoded = decodeEntityBody(text.slice(amp + 1, semi));
        output += decoded === null ? text.slice(cursor, semi + 1) : text.slice(cursor, amp) + decoded;
        cursor = semi + 1;
    }
}

const splitQualifiedName = (name: string): { prefix: string | null; localName: string } => {
    const colon = name.indexOf(':');
    return colon === -1 ? { prefix: null, localName: name } : { prefix: name.slice(0, colon), localName: name.slice(colon + 1) };
};

function collectElements(root: MiniXmlElement, includeRoot: boolean): MiniXmlElement[] {
    const result: MiniXmlElement[] = [];
    const walk = (element: MiniXmlElement): void => {
        result.push(element);
        for (const child of element.childNodes) if (child.nodeType === 1) walk(child);
    };
    if (includeRoot) walk(root);
    else for (const child of root.childNodes) if (child.nodeType === 1) walk(child);
    return result;
}

class TextNode implements MiniXmlText {
    readonly nodeType = 3 as const;
    readonly nodeName = '#text' as const;
    readonly localName = null;
    parent: MiniXmlElement | null = null;
    constructor(readonly textContent: string) {}
}

class ElementNode implements MiniXmlElement {
    readonly nodeType = 1 as const;
    readonly nodeName: string;
    readonly tagName: string;
    readonly localName: string;
    readonly prefix: string | null;
    readonly namespaceURI: string | null;
    parent: MiniXmlElement | null = null;
    readonly attributes: MiniXmlAttribute[] = [];
    readonly childNodes: MiniXmlNode[] = [];
    private readonly namespaces: Readonly<Record<string, string>>;

    constructor(nodeName: string, namespaceURI: string | null, namespaces: Readonly<Record<string, string>>) {
        this.nodeName = nodeName;
        this.tagName = nodeName;
        this.namespaceURI = namespaceURI;
        this.namespaces = namespaces;
        const parts = splitQualifiedName(nodeName);
        this.prefix = parts.prefix;
        this.localName = parts.localName;
    }

    hasAttributes(): boolean { return this.attributes.length > 0; }
    getAttribute(name: string): string | null { return this.attributes.find((attribute) => attribute.name === name || attribute.localName === name)?.value ?? null; }
    getAttributeNS(namespaceURI: string | null, localName: string): string | null { return this.attributes.find((attribute) => attribute.namespaceURI === namespaceURI && attribute.localName === localName)?.value ?? null; }
    setAttribute(name: string, value: string): void { const parts = splitQualifiedName(name); this.upsert(this.makeAttribute(name, parts, parts.prefix === null ? null : (this.namespaces[parts.prefix] ?? null), value)); }
    setAttributeNS(namespaceURI: string | null, qualifiedName: string, value: string): void { this.upsert(this.makeAttribute(qualifiedName, splitQualifiedName(qualifiedName), namespaceURI, value)); }
    getElementsByTagName(name: string): MiniXmlElement[] { return collectElements(this, false).filter((element) => name === '*' || element.nodeName === name || element.localName === name); }
    getElementsByTagNameNS(namespaceURI: string | null, localName: string): MiniXmlElement[] { return collectElements(this, false).filter((element) => (namespaceURI === '*' || element.namespaceURI === namespaceURI) && (localName === '*' || element.localName === localName)); }
    get textContent(): string { return this.childNodes.map((child) => child.textContent).join(''); }
    set textContent(value: string) { this.childNodes.length = 0; this.childNodes.push(new TextNode(value)); }

    private makeAttribute(name: string, parts: { prefix: string | null; localName: string }, namespaceURI: string | null, value: string): MiniXmlAttribute {
        return { name, nodeName: name, localName: parts.localName, prefix: parts.prefix, namespaceURI, value };
    }
    private upsert(attribute: MiniXmlAttribute): void { const index = this.attributes.findIndex((existing) => existing.namespaceURI === attribute.namespaceURI && existing.localName === attribute.localName); if (index === -1) this.attributes.push(attribute); else this.attributes[index] = attribute; }
}

class DocumentNode implements MiniXmlDocument {
    constructor(public documentElement: MiniXmlElement | null) {}
    getElementsByTagName(name: string): MiniXmlElement[] { return this.documentElement === null ? [] : collectElements(this.documentElement, true).filter((element) => name === '*' || element.nodeName === name || element.localName === name); }
    getElementsByTagNameNS(namespaceURI: string | null, localName: string): MiniXmlElement[] { return this.documentElement === null ? [] : collectElements(this.documentElement, true).filter((element) => (namespaceURI === '*' || element.namespaceURI === namespaceURI) && (localName === '*' || element.localName === localName)); }
}

interface RawAttribute { name: string; value: string }

class XmlScanner {
    private position = 0;
    private depth = 0;
    constructor(private readonly source: string) {}

    parseDocument(): MiniXmlDocument {
        this.assertBytes();
        if (this.source.charCodeAt(0) === 0xfeff) this.position = 1;
        this.skipProlog();
        if (this.position >= this.source.length) return new DocumentNode(null);
        const root = this.readElement(BASE_NAMESPACES);
        for (;;) {
            this.skipWhitespace();
            if (this.position >= this.source.length) break;
            if (this.source.startsWith('<!--', this.position)) this.readComment();
            else if (this.source.startsWith('<?', this.position)) this.readProcessingInstruction();
            else fail('PARSE_ERROR', 'source', 'trailing content after the root element');
        }
        return new DocumentNode(root);
    }

    private assertBytes(): void { if (new TextEncoder().encode(this.source).byteLength > MAX_PAYLOAD_BYTES) fail('PAYLOAD_TOO_LARGE', 'source', 'XML payload exceeds the 4 MiB budget'); }

    private skipProlog(): void {
        for (;;) {
            this.skipWhitespace();
            if (this.source.startsWith('<?', this.position)) this.readProcessingInstruction();
            else if (this.source.startsWith('<!--', this.position)) this.readComment();
            else if (this.source.startsWith('<!', this.position)) this.rejectMarkupDeclaration();
            else return;
        }
    }

    private rejectMarkupDeclaration(): never {
        if (this.source.startsWith('<!DOCTYPE', this.position) || this.source.startsWith('<!ENTITY', this.position)) {
            fail('PARSE_ERROR', 'source', 'DOCTYPE / ENTITY declarations are not allowed');
        }
        return fail('PARSE_ERROR', 'source', 'unsupported markup declaration');
    }

    private readElement(inheritedNamespaces: Readonly<Record<string, string>>): ElementNode {
        this.depth += 1;
        if (this.depth > MAX_DEPTH) fail('DEPTH_EXCEEDED', 'source', `nesting deeper than ${MAX_DEPTH} elements`);
        this.expect('<');
        const tagName = this.readName();
        const namespaces = Object.create(null) as Record<string, string>;
        for (const key of Object.keys(inheritedNamespaces)) namespaces[key] = inheritedNamespaces[key];
        const rawAttributes: RawAttribute[] = [];
        let selfClosing = false;
        for (;;) {
            this.skipWhitespace();
            if (this.source.startsWith('/>', this.position)) { this.position += 2; selfClosing = true; break; }
            if (this.source[this.position] === '>') { this.position += 1; break; }
            if (this.position >= this.source.length) fail('PARSE_ERROR', 'source', `unclosed tag <${tagName}>`);
            const attributeName = this.readName();
            this.skipWhitespace();
            this.expect('=');
            this.skipWhitespace();
            const value = this.readQuotedValue();
            if (attributeName === 'xmlns') namespaces[''] = value;
            else if (attributeName.startsWith('xmlns:')) namespaces[attributeName.slice(6)] = value;
            else rawAttributes.push({ name: attributeName, value });
        }
        const parts = splitQualifiedName(tagName);
        const element = new ElementNode(tagName, parts.prefix === null ? (namespaces[''] ?? null) : (namespaces[parts.prefix] ?? null), namespaces);
        for (const raw of rawAttributes) {
            const attributeParts = splitQualifiedName(raw.name);
            const attributeNamespace = attributeParts.prefix === null ? null : (attributeParts.prefix === 'xmlns' ? XMLNS_NS : (namespaces[attributeParts.prefix] ?? null));
            element.attributes.push({ name: raw.name, nodeName: raw.name, localName: attributeParts.localName, prefix: attributeParts.prefix, namespaceURI: attributeNamespace, value: raw.value });
        }
        if (selfClosing) { this.depth -= 1; return element; }
        this.readChildren(element, namespaces);
        this.expect('</');
        const closeName = this.readName();
        if (closeName !== tagName) fail('PARSE_ERROR', 'source', `mismatched close tag </${closeName}> for <${tagName}>`);
        this.skipWhitespace();
        this.expect('>');
        this.depth -= 1;
        return element;
    }

    private readChildren(element: ElementNode, namespaces: Readonly<Record<string, string>>): void {
        for (;;) {
            if (this.position >= this.source.length) fail('PARSE_ERROR', 'source', `unclosed tag <${element.tagName}>`);
            if (this.source.startsWith('</', this.position)) return;
            if (this.source[this.position] !== '<') { element.childNodes.push(new TextNode(this.readText())); continue; }
            if (this.source.startsWith('<!--', this.position)) this.readComment();
            else if (this.source.startsWith('<![CDATA[', this.position)) element.childNodes.push(new TextNode(this.readCdata()));
            else if (this.source.startsWith('<?', this.position)) this.readProcessingInstruction();
            else if (this.source.startsWith('<!', this.position)) this.rejectMarkupDeclaration();
            else { const child = this.readElement(namespaces); child.parent = element; element.childNodes.push(child); }
        }
    }

    private readText(): string { const start = this.position; const end = this.source.indexOf('<', start); this.position = end === -1 ? this.source.length : end; return decodeEntities(this.source.slice(start, this.position)); }

    private readDelimited(open: string, close: string): string {
        this.position += open.length;
        const end = this.source.indexOf(close, this.position);
        if (end === -1) fail('PARSE_ERROR', 'source', `unclosed ${open}`);
        const content = this.source.slice(this.position, end);
        this.position = end + close.length;
        return content;
    }

    private readCdata(): string { return this.readDelimited('<![CDATA[', ']]>'); }
    private readComment(): void { this.readDelimited('<!--', '-->'); }
    private readProcessingInstruction(): void { this.readDelimited('<?', '?>'); }

    private readQuotedValue(): string {
        const quote = this.source[this.position];
        if (quote !== '"' && quote !== "'") fail('PARSE_ERROR', 'source', 'attribute value must be quoted');
        this.position += 1;
        const end = this.source.indexOf(quote, this.position);
        if (end === -1) fail('PARSE_ERROR', 'source', 'unclosed attribute value');
        const value = this.source.slice(this.position, end);
        this.position = end + 1;
        return decodeEntities(value);
    }

    private readName(): string {
        if (this.position >= this.source.length || !isNameStart(this.source[this.position])) fail('PARSE_ERROR', 'source', 'expected an XML name');
        const start = this.position;
        while (this.position < this.source.length && isNameChar(this.source[this.position])) this.position += 1;
        return this.source.slice(start, this.position);
    }

    private skipWhitespace(): void { while (this.position < this.source.length && isWhitespace(this.source[this.position])) this.position += 1; }

    private expect(value: string): void {
        if (!this.source.startsWith(value, this.position)) fail('PARSE_ERROR', 'source', `expected ${JSON.stringify(value)}`);
        this.position += value.length;
    }
}

export function createMiniXmlDomParser(): MiniXmlDomParser {
    return {
        parseFromString(source: string): MiniXmlDocument {
            if (typeof source !== 'string') fail('PARSE_ERROR', 'source', 'source must be a string');
            return new XmlScanner(source).parseDocument();
        },
    };
}
