import { checkProgram, parse } from '../../src/core/index.ts';

function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) {
    return { program: null, diagnostics: parsed.diagnostics };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

export function liveV09Track2Case(c: string): boolean {
  switch (c) {
    case 'pub_ghost_rule':
      return checkInline(`canon 0.9\narea p\npub ghost rule f() -> Int because "test pub ghost rejection" = 1`).diagnostics.some(d => d.code === 'E310');
    case 'ghost_in_guard':
      return checkInline(`canon 0.9\narea p\nstate { ghost var g: Bool = false }\naction a() -> Unit because "test ghost in requires" { requires state.g }`).diagnostics.some(d => d.code === 'E320');
    case 'ghost_in_return':
      return checkInline(`canon 0.9\narea p\nstate { ghost var g: Int = 0 }\naction a() -> Int because "test ghost in return" { return state.g }`).diagnostics.some(d => d.code === 'E320');
    case 'ghost_in_runtime_assign':
      return checkInline(`canon 0.9\narea p\nstate { ghost var g: Int = 0\n var r: Int = 0 }\naction a() -> Unit because "test ghost to runtime assign" { state.r := state.g }`).diagnostics.some(d => d.code === 'E320');
    case 'ghost_in_ghost_block': {
      const diags = checkInline(`canon 0.9\narea p\nstate { ghost var g: Int = 0 }\naction a() -> Unit because "test ghost write in ghost block" { ghost { state.g := 1 } }`).diagnostics;
      return !diags.some(d => d.code === 'E320' || d.code === 'E310');
    }
    case 'decimal_valid_38_38':
      return !checkInline(`canon 0.9\narea p\ntype D = Decimal(38, 38)`).diagnostics.some(d => d.code === 'E328');
    case 'decimal_bad_p39':
      return checkInline(`canon 0.9\narea p\ntype D = Decimal(39, 2)`).diagnostics.some(d => d.code === 'E328');
    case 'decimal_bad_s_gt_p':
      return checkInline(`canon 0.9\narea p\ntype D = Decimal(5, 6)`).diagnostics.some(d => d.code === 'E328');
    default:
      return false;
  }
}
