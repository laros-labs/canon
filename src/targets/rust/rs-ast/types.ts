export interface RsSpan {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly col: number;
  readonly endLine: number;
  readonly endCol: number;
}

export type RsTokenKind =
  | 'ident'
  | 'raw_ident'
  | 'keyword'
  | 'lifetime'
  | 'string'
  | 'raw_string'
  | 'byte_string'
  | 'raw_byte_string'
  | 'c_string'
  | 'raw_c_string'
  | 'char'
  | 'byte'
  | 'number'
  | 'doc_outer'
  | 'doc_inner'
  | 'comment'
  | 'punct'
  | 'eof';

export interface RsToken {
  readonly kind: RsTokenKind;
  /** Unescaped/normalized text (e.g. without `r#` for raw_ident). */
  readonly value: string;
  /** Exact source slice as written in the input. */
  readonly raw: string;
  readonly span: RsSpan;
  readonly isRaw?: boolean;
}

export type RsVisibilityKind = 'private' | 'pub' | 'pub_crate' | 'pub_super' | 'pub_self' | 'pub_in';

export interface RsVisibility {
  readonly kind: RsVisibilityKind;
  readonly path?: string;
  readonly span?: RsSpan;
}

export interface RsAttr {
  readonly inner: boolean;
  readonly name: string;
  readonly args?: string;
  readonly raw: string;
  readonly span: RsSpan;
  readonly isCfgTest: boolean;
  readonly allows: readonly string[];
  readonly derives: readonly string[];
}

export interface RsDocComment {
  readonly inner: boolean;
  readonly text: string;
  readonly span: RsSpan;
}

export interface RsUseTree {
  readonly kind: 'path' | 'name' | 'alias' | 'glob' | 'group' | 'self';
  readonly name?: string;
  readonly alias?: string;
  readonly items?: readonly RsUseTree[];
  readonly span: RsSpan;
}

export interface RsUseItem {
  readonly kind: 'use';
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly leadingColon: boolean;
  readonly tree: RsUseTree;
  readonly span: RsSpan;
}

export interface RsParam {
  readonly pattern: string;
  readonly typeText?: string;
  readonly isSelf: boolean;
  readonly isMut: boolean;
  readonly localNames: readonly string[];
  readonly span: RsSpan;
}

export interface RsFnModifiers {
  readonly isAsync: boolean;
  readonly isConst: boolean;
  readonly isUnsafe: boolean;
  readonly isGen: boolean;
  readonly externAbi?: string;
}

export interface RsFnDecl {
  readonly kind: 'fn';
  readonly name: string;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly modifiers: RsFnModifiers;
  readonly generics?: string;
  readonly params: readonly RsParam[];
  readonly returnType?: string;
  readonly whereClause?: string;
  readonly hasBody: boolean;
  readonly bodySpan?: RsSpan;
  readonly bodyTokens: readonly RsToken[];
  readonly isCfgTest: boolean;
  readonly span: RsSpan;
}

export interface RsField {
  readonly name?: string;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly typeText: string;
  readonly span: RsSpan;
}

export interface RsStructDecl {
  readonly kind: 'struct';
  readonly name: string;
  readonly structKind: 'named' | 'tuple' | 'unit';
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly generics?: string;
  readonly whereClause?: string;
  readonly fields: readonly RsField[];
  readonly span: RsSpan;
}

export interface RsVariant {
  readonly name: string;
  readonly variantKind: 'unit' | 'tuple' | 'struct';
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly fields: readonly RsField[];
  readonly discriminant?: string;
  readonly span: RsSpan;
}

export interface RsEnumDecl {
  readonly kind: 'enum';
  readonly name: string;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly generics?: string;
  readonly whereClause?: string;
  readonly variants: readonly RsVariant[];
  readonly span: RsSpan;
}

export interface RsTraitDecl {
  readonly kind: 'trait';
  readonly name: string;
  readonly isUnsafe: boolean;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly generics?: string;
  readonly superTraits?: string;
  readonly whereClause?: string;
  readonly innerAttrs: readonly RsAttr[];
  readonly innerDocs: readonly RsDocComment[];
  readonly items: readonly RsItem[];
  readonly bodySpan?: RsSpan;
  readonly span: RsSpan;
}

export interface RsImplBlock {
  readonly kind: 'impl';
  readonly isUnsafe: boolean;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly generics?: string;
  readonly traitPath?: string;
  readonly selfType: string;
  readonly whereClause?: string;
  readonly innerAttrs: readonly RsAttr[];
  readonly innerDocs: readonly RsDocComment[];
  readonly items: readonly RsItem[];
  readonly bodySpan?: RsSpan;
  readonly span: RsSpan;
}

export interface RsTypeAlias {
  readonly kind: 'type';
  readonly name: string;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly generics?: string;
  readonly bounds?: string;
  readonly whereClause?: string;
  readonly targetType?: string;
  readonly span: RsSpan;
}

export interface RsConstItem {
  readonly kind: 'const';
  readonly name: string;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly typeText: string;
  readonly valueText?: string;
  readonly span: RsSpan;
}

export interface RsStaticItem {
  readonly kind: 'static';
  readonly name: string;
  readonly isMut: boolean;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly typeText: string;
  readonly valueText?: string;
  readonly span: RsSpan;
}

export interface RsModDecl {
  readonly kind: 'mod';
  readonly name: string;
  readonly isInline: boolean;
  readonly vis: RsVisibility;
  readonly attrs: readonly RsAttr[];
  readonly doc: readonly RsDocComment[];
  readonly innerAttrs: readonly RsAttr[];
  readonly innerDocs: readonly RsDocComment[];
  readonly items: readonly RsItem[];
  readonly bodySpan?: RsSpan;
  readonly isCfgTest: boolean;
  readonly span: RsSpan;
}

export type RsItem =
  | RsUseItem
  | RsFnDecl
  | RsStructDecl
  | RsEnumDecl
  | RsTraitDecl
  | RsImplBlock
  | RsTypeAlias
  | RsConstItem
  | RsStaticItem
  | RsModDecl;

export interface RsPattern {
  readonly kind:
    | 'wildcard'
    | 'ident'
    | 'path'
    | 'tuple_struct'
    | 'struct'
    | 'tuple'
    | 'slice'
    | 'or'
    | 'literal'
    | 'range'
    | 'ref'
    | 'other';
  readonly text: string;
  readonly path?: string;
  readonly bindings: readonly string[];
  readonly hasWildcard: boolean;
  readonly hasRest: boolean;
  readonly span: RsSpan;
}

export interface RsMatchArm {
  readonly patterns: readonly RsPattern[];
  readonly guard?: string;
  readonly bodySpan: RsSpan;
  readonly bodyTokens: readonly RsToken[];
  readonly span: RsSpan;
}

export interface RsMatchExpr {
  readonly kind: 'match' | 'matches_macro';
  readonly scrutinee: string;
  readonly arms: readonly RsMatchArm[];
  readonly hasWildcard: boolean;
  readonly span: RsSpan;
}

export type RsLocalBindingKind =
  | 'param'
  | 'let'
  | 'closure'
  | 'match_arm'
  | 'for'
  | 'if_let'
  | 'while_let'
  | 'const_param';

export interface RsLocalBinding {
  readonly name: string;
  readonly kind: RsLocalBindingKind;
  readonly scopeDepth: number;
  readonly span: RsSpan;
}

export interface RsCallExpr {
  readonly callee: string;
  readonly segments: readonly string[];
  readonly isMethod: boolean;
  readonly isMacro: boolean;
  readonly argCount: number;
  readonly shadowed: boolean;
  readonly shadowKind?: RsLocalBindingKind;
  readonly span: RsSpan;
}

export interface RsIdentRef {
  readonly name: string;
  readonly path?: string;
  readonly span: RsSpan;
}

export interface RsFunctionSkeleton {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly lines: number;
  readonly paramCount: number;
  readonly nodeCount: number;
  readonly tokens: readonly string[];
  readonly exactKey: string;
  readonly shingles: ReadonlyMap<string, number>;
}

export type CargoDepSection =
  | 'dependencies'
  | 'dev-dependencies'
  | 'build-dependencies'
  | 'workspace.dependencies';

export interface CargoDependency {
  readonly alias: string;
  readonly packageName: string;
  readonly version?: string;
  readonly workspace?: boolean;
  readonly path?: string;
  readonly git?: string;
  readonly optional?: boolean;
  readonly section: CargoDepSection;
}

export interface CargoManifestInfo {
  readonly packageName?: string;
  readonly edition?: string;
  readonly workspaceMembers: readonly string[];
  readonly dependencies: readonly CargoDependency[];
  readonly devDependencies: readonly CargoDependency[];
  readonly buildDependencies: readonly CargoDependency[];
  readonly workspaceDependencies: readonly CargoDependency[];
}

export interface RsAstFile {
  readonly path: string;
  readonly source: string;
  readonly tokens: readonly RsToken[];
  readonly innerAttrs: readonly RsAttr[];
  readonly innerDocs: readonly RsDocComment[];
  readonly items: readonly RsItem[];
  readonly lineOffsets: readonly number[];
}
