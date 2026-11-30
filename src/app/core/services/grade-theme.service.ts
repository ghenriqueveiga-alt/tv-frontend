import { Injectable, computed, signal } from '@angular/core';

/** Cores base do estilo da grade: só estas viram <input type="color"> no painel
 *  🎨 e são injetadas no template como as variáveis --g-*; todo o resto (texto
 *  secundário, superfície alternada, hovers) o CSS deriva com color-mix. */
export interface TemaGrade {
  /** Fundo da página. */
  bg: string;
  /** Header, cards, cabeçalho de dia e barra de páginas. */
  surface: string;
  border: string;
  text: string;
  /** Aba ativa, setas, ícone do header e "hoje". */
  accent: string;
  /** Barra vermelha do horário atual. */
  now: string;
}

/** Temas prontos: um clique troca as 6 cores de uma vez. Acentos ficam em
 *  tons médios/fortes porque viram fundo de chip/aba ativa com texto branco. */
export const TEMAS: { id: string; nome: string; cores: TemaGrade }[] = [
  // ── claros ──
  { id: 'claro', nome: 'Claro', cores: { bg: '#f8fafc', surface: '#ffffff', border: '#e2e8f0', text: '#0f172a', accent: '#0f172a', now: '#ef4444' } },
  { id: 'azul-gelo', nome: 'Azul gelo', cores: { bg: '#f0f7ff', surface: '#ffffff', border: '#cfe3fb', text: '#0f2942', accent: '#2563eb', now: '#ef4444' } },
  { id: 'pastel', nome: 'Pastel', cores: { bg: '#f6f4fb', surface: '#ffffff', border: '#e4dcf7', text: '#2b2545', accent: '#8b5cf6', now: '#fb7185' } },
  { id: 'menta', nome: 'Menta', cores: { bg: '#f1faf5', surface: '#ffffff', border: '#d1eee0', text: '#10382b', accent: '#0d9488', now: '#ef4444' } },
  { id: 'rose', nome: 'Rosé', cores: { bg: '#fdf2f6', surface: '#fffafb', border: '#f7d8e4', text: '#3f1f2c', accent: '#db2777', now: '#f43f5e' } },
  { id: 'solar', nome: 'Solar', cores: { bg: '#fffbeb', surface: '#ffffff', border: '#fde4ba', text: '#3b2f0b', accent: '#d97706', now: '#dc2626' } },
  { id: 'pessego', nome: 'Pêssego', cores: { bg: '#fff5ed', surface: '#fffdfa', border: '#ffdcc2', text: '#4a2b16', accent: '#ea580c', now: '#ef4444' } },
  { id: 'sepia', nome: 'Sépia', cores: { bg: '#f7f1e5', surface: '#fffbf2', border: '#e0d3bd', text: '#3d3226', accent: '#8a5a2b', now: '#c2410c' } },
  { id: 'agua', nome: 'Água', cores: { bg: '#effbfd', surface: '#ffffff', border: '#cdeef5', text: '#0c3b45', accent: '#0e7490', now: '#f43f5e' } },
  { id: 'contraste', nome: 'Contraste', cores: { bg: '#ffffff', surface: '#ffffff', border: '#000000', text: '#000000', accent: '#000000', now: '#d00000' } },
  // ── escuros ──
  { id: 'escuro', nome: 'Escuro', cores: { bg: '#0f172a', surface: '#1e293b', border: '#334155', text: '#e2e8f0', accent: '#2563eb', now: '#ef4444' } },
  { id: 'noturno', nome: 'Noturno', cores: { bg: '#0b1120', surface: '#131c31', border: '#24304d', text: '#dbeafe', accent: '#3b82f6', now: '#f43f5e' } },
  { id: 'grafite', nome: 'Grafite', cores: { bg: '#151515', surface: '#212121', border: '#3b3b3b', text: '#e8e8e8', accent: '#f59e0b', now: '#ef4444' } },
  { id: 'oled', nome: 'OLED', cores: { bg: '#000000', surface: '#0a0a0a', border: '#2a2a2a', text: '#f5f5f5', accent: '#3b82f6', now: '#ff3b3b' } },
  { id: 'cyber', nome: 'Cyber', cores: { bg: '#0a0a14', surface: '#131230', border: '#2d2b66', text: '#eef2ff', accent: '#0891b2', now: '#ff2e97' } },
  { id: 'aurora', nome: 'Aurora', cores: { bg: '#12091f', surface: '#1f1336', border: '#3c2664', text: '#ece4ff', accent: '#8b5cf6', now: '#f472b6' } },
  { id: 'vinho', nome: 'Vinho', cores: { bg: '#190d12', surface: '#2a141d', border: '#552436', text: '#f7e3ea', accent: '#e11d48', now: '#fb7185' } },
  { id: 'cafe', nome: 'Café', cores: { bg: '#1c1410', surface: '#2a1f18', border: '#4d3a2d', text: '#f0e3d5', accent: '#d97706', now: '#e05252' } },
  { id: 'floresta', nome: 'Floresta', cores: { bg: '#0c1410', surface: '#15221b', border: '#2a4a3a', text: '#ddf5e7', accent: '#059669', now: '#f87171' } },
  { id: 'oceano', nome: 'Oceano', cores: { bg: '#06141a', surface: '#0d2630', border: '#1f4e5f', text: '#d8f3f7', accent: '#0284c7', now: '#fb7185' } },
  { id: 'matrix', nome: 'Matrix', cores: { bg: '#000000', surface: '#001a06', border: '#0d4a20', text: '#c6ffcf', accent: '#16a34a', now: '#ff4444' } },
];

/** Ordem e rótulo dos campos de cor do painel. */
export const CAMPOS_TEMA: { chave: keyof TemaGrade; nome: string }[] = [
  { chave: 'bg', nome: 'Fundo' },
  { chave: 'surface', nome: 'Cards' },
  { chave: 'border', nome: 'Bordas' },
  { chave: 'text', nome: 'Texto' },
  { chave: 'accent', nome: 'Destaque' },
  { chave: 'now', nome: 'Barra agora' },
];

/** Mistura duas cores hex (#rrggbb) com `pctA%` de `a` e o restante de `b` —
 *  o mesmo color-mix que o grade.css faz, só que em TS (para o header). */
function misturarHex(a: string, b: string, pctA: number): string {
  const pa = parseInt(a.slice(1, 3), 16);
  const ra = parseInt(a.slice(3, 5), 16);
  const ba = parseInt(a.slice(5, 7), 16);
  const pb = parseInt(b.slice(1, 3), 16);
  const rb = parseInt(b.slice(3, 5), 16);
  const bb = parseInt(b.slice(5, 7), 16);
  const t = pctA / 100;
  const to2 = (v: number) => Math.round(v).toString(16).padStart(2, '0');
  return `#${to2(pa * t + pb * (1 - t))}${to2(ra * t + rb * (1 - t))}${to2(ba * t + bb * (1 - t))}`;
}

/** Tema efetivo + as 4 cores derivadas que o grade.css calcula com color-mix
 *  (superfície alternada, texto secundário/fraco e hover do accent). */
export interface TemaGradeDerivado extends TemaGrade {
  surface2: string;
  textMuted: string;
  textDim: string;
  hover: string;
}

/**
 * Fonte única do tema da grade (botão 🎨): preset + sobrescrições livres,
 * gravados no localStorage. Tanto a página da grade quanto o header leem
 * deste service, então trocar o tema atualiza os dois ao vivo.
 */
@Injectable({ providedIn: 'root' })
export class GradeThemeService {
  private static readonly TEMA_KEY = 'grade-tema';

  readonly temas = TEMAS;
  readonly camposTema = CAMPOS_TEMA;

  private static lerTema(): { id: string; custom: Partial<TemaGrade> | null } {
    const padrao = { id: 'claro', custom: null } as const;
    try {
      const bruto = localStorage.getItem(GradeThemeService.TEMA_KEY);
      if (!bruto) return { ...padrao };
      const dados = JSON.parse(bruto) as { id?: unknown; custom?: unknown };
      const id = typeof dados.id === 'string' && TEMAS.some((t) => t.id === dados.id) ? dados.id : 'claro';
      const custom = dados.custom && typeof dados.custom === 'object'
        ? (dados.custom as Partial<TemaGrade>)
        : null;
      return { id, custom };
    } catch {
      return { ...padrao };
    }
  }

  private readonly temaSalvo = GradeThemeService.lerTema();

  readonly temaId = signal<string>(this.temaSalvo.id);
  readonly temaCustom = signal<Partial<TemaGrade> | null>(this.temaSalvo.custom);

  /** Cores efetivas: preset escolhido + o que o usuário sobrescreveu. */
  readonly tema = computed<TemaGrade>(() => {
    const preset = TEMAS.find((t) => t.id === this.temaId()) ?? TEMAS[0];
    return { ...preset.cores, ...(this.temaCustom() ?? {}) };
  });

  /** As 6 cores + as derivadas (as mesmas fórmulas do grade.css). */
  readonly temaDerivado = computed<TemaGradeDerivado>(() => {
    const t = this.tema();
    return {
      ...t,
      surface2: misturarHex(t.text, t.surface, 4),
      textMuted: misturarHex(t.text, t.surface, 40),
      textDim: misturarHex(t.text, t.surface, 62),
      hover: misturarHex(t.accent, t.surface, 8),
    };
  });

  escolherTema(id: string): void {
    this.temaId.set(id);
    this.temaCustom.set(null);
    this.salvarTema();
  }

  aplicarCor(chave: keyof TemaGrade, valor: string): void {
    if (!valor) return;
    this.temaCustom.set({ ...(this.temaCustom() ?? {}), [chave]: valor });
    this.salvarTema();
  }

  restaurarTema(): void {
    this.temaId.set('claro');
    this.temaCustom.set(null);
    this.salvarTema();
  }

  private salvarTema(): void {
    try {
      localStorage.setItem(GradeThemeService.TEMA_KEY, JSON.stringify({ id: this.temaId(), custom: this.temaCustom() }));
    } catch {
      // Navegador em modo privado: o tema vale só nesta sessão.
    }
  }
}
