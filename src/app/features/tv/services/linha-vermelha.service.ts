import { Injectable, signal, computed, effect, OnDestroy } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject } from 'rxjs';
import { environment } from '../../../../environments/environment';

export interface LinhaChangeEvent {
  slot: string | null;
  pagina: number;
  diaIdx: number | null;
}

/** Uma "linha vermelha" salva: aponta para um slot/dia/página do jogador. */
export interface LinhaItem {
  id: string;
  nome: string;
  slot: string | null;
  pagina: number;
  diaIdx: number | null;
  cor: string;
  desde: number;
}

/** Paleta do criador aleatório. A primeira é o vermelho tradicional. */
export const CORES_LINHA = [
  '#ef4444', '#f97316', '#eab308', '#22c55e',
  '#06b6d4', '#3b82f6', '#a855f7', '#ec4899',
];

interface LinhaState {
  slot: string | null;
  pagina: number;
  diaIdx: number | null;
  desde: number;
  /* Campos novos: o backend guarda o payload inteiro, então clientes antigos
     continuam lendo só slot/pagina/diaIdx/desde sem quebrar. */
  linhas?: LinhaItem[];
  ativaId?: string | null;
  /** Lápides: sem elas, uma linha removida reaparecia quando outro cliente
   *  com estado antigo fazia merge e voltava a publicar a lista. */
  removidas?: string[];
}

/** Posição efetiva de uma linha: ela não fica presa no slot em que foi criada,
 *  anda pela grade de 30 em 30 minutos (e de dia em dia), dando a volta na
 *  semana. `diaIdx`/`slot` são o bloco que o player toca agora; `faseSeg` é o
 *  quanto já andou dentro dele (a mesma fase do relógio usada pela grade). */
export interface PosicaoLinha {
  diaIdx: number;
  slot: string;
  faseSeg: number;
  /** Quantos slots a linha já percorreu desde a criação (0…n). */
  avancos: number;
}

const SLOTS_DIA = 48;          // 24 h / 30 min
const SLOTS_SEMANA = SLOTS_DIA * 7;

/** Minutos (0…1439) de um horário "HH:MM". */
function minutosDoSlot(slot: string): number | null {
  const [h, m] = slot.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

/**
 * Calcula onde a linha está agora. A âncora é `linha.desde` (criação, comum a
 * todas as abas/dispositivos): a fase inicial é a do relógio naquele instante e
 * a cada 30 min ela ganha +1 slot. Assim o marcador da grade e o player usam
 * exatamente o mesmo bloco, sem reiniciar o bloco anterior.
 */
export function posicaoLinha(
  linha: Pick<LinhaItem, 'slot' | 'diaIdx' | 'desde'>,
  agoraMs: number = Date.now(),
): PosicaoLinha | null {
  if (!linha.slot) return null;
  const minutos = minutosDoSlot(linha.slot);
  if (minutos === null) return null;

  const slotIdx = ((Math.round(minutos / 30) % SLOTS_DIA) + SLOTS_DIA) % SLOTS_DIA;
  const desde = linha.desde > 0 ? linha.desde : agoraMs;
  const base = new Date(desde);
  // Fase do relógio na criação: quanto já tinha andado do slot de 30 min.
  const faseBase = (base.getMinutes() % 30) * 60 + base.getSeconds() + base.getMilliseconds() / 1000;
  // Sem dia definido, ancora no dia da criação (segunda = 0 … domingo = 6).
  const diaBase = linha.diaIdx !== null && linha.diaIdx !== undefined
    ? ((Math.trunc(linha.diaIdx) % 7) + 7) % 7
    : (base.getDay() + 6) % 7;

  const decorrido = Math.max(0, (agoraMs - desde) / 1000);
  const total = decorrido + faseBase;
  const avancos = Math.floor(total / (30 * 60));
  const faseSeg = total - avancos * 30 * 60;

  const absoluto = diaBase * SLOTS_DIA + slotIdx + avancos;
  const pos = ((absoluto % SLOTS_SEMANA) + SLOTS_SEMANA) % SLOTS_SEMANA;
  const diaIdx = Math.floor(pos / SLOTS_DIA);
  const slotDoDia = pos % SLOTS_DIA;
  const hora = Math.floor(slotDoDia / 2).toString().padStart(2, '0');
  const minuto = slotDoDia % 2 === 0 ? '00' : '30';

  return { diaIdx, slot: `${hora}:${minuto}`, faseSeg, avancos };
}

@Injectable({ providedIn: 'root' })
export class LinhaVermelhaService implements OnDestroy {

  private readonly apiUrl = environment.API_URL + '/api/v1/linha-vermelha';

  readonly slot = signal<string | null>(null);
  readonly pagina = signal(0);
  readonly diaIdx = signal<number | null>(null);
  readonly desde = signal(0);

  /** Todas as linhas criadas (grade) e qual delas o ao-vivo está seguindo. */
  readonly linhas = signal<LinhaItem[]>([]);
  readonly removidas = signal<string[]>([]);
  readonly ativaId = signal<string | null>(null);
  readonly linhaAtiva = computed(() => this.linhas().find(l => l.id === this.ativaId()) ?? null);

  /** Modo sala: ao abrir `/tv/ao-vivo/linha/:id`, cada aba mantém a própria
   *  linha. O catálogo continua compartilhado; slot/página/dia/ativaId globais
   *  são ignorados por quem está numa sala isolada. */
  private _salaAtual: string | null = null;
  ativarSala(id: string): void {
    this._salaAtual = id;
  }

  readonly mudanca$ = new BehaviorSubject<LinhaChangeEvent | null>(null);

  private _pollTimer: any;
  private _lastServerState: string = '';
  /** Lápides realmente criadas nesta sessão. O `removidas` salvo no
   *  localStorage não pode apagar linhas que o servidor ainda mantém: ele é
   *  só um cache e pode estar desatualizado numa aba/dispositivo novo. */
  private readonly _remocoesPendentes = new Set<string>();
  private readonly _readicoesPendentes = new Set<string>();
  private _removidasServidor: string[] = [];
  /** Estado global mais recente do servidor: uma sala isolada o repassa
   *  intacto ao publicar o catálogo, para não apagar a seleção de outras abas. */
  private _globaisServidor: Pick<LinhaState, 'slot' | 'pagina' | 'diaIdx' | 'desde' | 'ativaId'> = {
    slot: null, pagina: 0, diaIdx: null, desde: 0, ativaId: null,
  };
  private _http: HttpClient | null = null;
  /** Janela curta em que a página escolhida na grade não pode ser sobrescrita
   *  por um estado antigo que ainda estava em voo no polling. */
  private _paginaLocalAte = 0;

  private _storageHandler = (e: StorageEvent) => {
    if (e.key !== this._chave()) return;
    this._recuperar(this._salaAtual === null);
    this.mudanca$.next({
      slot: this.slot(),
      pagina: this.pagina(),
      diaIdx: this.diaIdx(),
    });
  };

  constructor(http: HttpClient) {
    this._http = http;
    effect(() => this._persistirLocal(), { allowSignalWrites: false });
    this._recuperar();
    window.addEventListener('storage', this._storageHandler);
    this._startPolling();
  }

  ngOnDestroy(): void {
    window.removeEventListener('storage', this._storageHandler);
    if (this._pollTimer) clearInterval(this._pollTimer);
  }

  private _chave(): string {
    return `linha-vermelha`;
  }

  private _estado(): LinhaState {
    // Numa sala isolada o player/chat NÃO usam estes campos globais (eles vêm
    // da linha da rota). Ao publicar, repassamos o estado global real do
    // servidor intacto — assim uma aba em sala jamais sobrescreve a seleção
    // global nem "briga" com outra aba. Só o catálogo (linhas/removidas) muda.
    const g = this._globaisServidor;
    const isolada = this._salaAtual !== null;
    return {
      slot: isolada ? g.slot : this.slot(),
      pagina: isolada ? g.pagina : this.pagina(),
      diaIdx: isolada ? g.diaIdx : this.diaIdx(),
      desde: isolada ? g.desde : this.desde(),
      linhas: this.linhas(),
      ativaId: isolada ? g.ativaId : this.ativaId(),
      removidas: this.removidas(),
    };
  }

  private _normalizarLinhas(value: unknown): LinhaItem[] {
    if (!Array.isArray(value)) return [];
    return value.filter((l: any) => l && typeof l === 'object').map((l: any) => ({
      id: String(l.id ?? this._novoId()),
      nome: String(l.nome ?? 'Linha'),
      slot: typeof l.slot === 'string' ? l.slot : null,
      pagina: Number(l.pagina) || 0,
      diaIdx: l.diaIdx === null || l.diaIdx === undefined ? null : Number(l.diaIdx),
      cor: typeof l.cor === 'string' && l.cor ? l.cor : CORES_LINHA[0],
      desde: Number(l.desde) || Date.now(),
    })).slice(-12);
  }

  private _normalizarRemovidas(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((id: any) => typeof id === 'string').map(String).slice(-50);
  }

  /** Server tombstones + remoções feitas agora; nunca o cache local antigo.
   *  Uma linha recriada nesta sessão volta a valer, mesmo se o servidor ainda
   *  tiver a lápide antiga — a nova lista é publicada logo em seguida. */
  private _removidasComPendentes(): string[] {
    const servidor = this._removidasServidor.filter(id => !this._readicoesPendentes.has(id));
    const locais = Array.from(this._remocoesPendentes).filter(id => !this._readicoesPendentes.has(id));
    return Array.from(new Set([...servidor, ...locais])).slice(-50);
  }

  private _novoId(): string {
    return `linha-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  private _persistirLocal(): void {
    try {
      localStorage.setItem(this._chave(), JSON.stringify(this._estado()));
    } catch { }
  }

  private _recuperar(globais = true): void {
    try {
      const data = localStorage.getItem(this._chave());
      if (!data) return;
      const parsed = JSON.parse(data);
      if (globais) {
        this.slot.set(parsed.slot ?? null);
        this.pagina.set(parsed.pagina ?? 0);
        this.diaIdx.set(parsed.diaIdx ?? null);
        this.desde.set(parsed.desde ?? 0);
      }
      this.removidas.set(this._normalizarRemovidas(parsed.removidas));
      this.linhas.set(this._normalizarLinhas(parsed.linhas).filter(l => !this.removidas().includes(l.id)));
      if (globais) this.ativaId.set(parsed.ativaId ?? null);
    } catch { }
  }

  private _startPolling(): void {
    this._pollTimer = setInterval(() => this._fetchServerState(), 1500);
    this._fetchServerState();
  }

  private _fetchServerState(): void {
    if (!this._http) return;
    this._http.get<LinhaState>(this.apiUrl).subscribe({
      next: (state) => {
        const key = JSON.stringify(state);
        if (key === this._lastServerState) return;
        this._lastServerState = key;

        const paginaRemota = state.pagina ?? 0;
        const preservarPaginaLocal = Date.now() < this._paginaLocalAte;
        const localChanged = this.slot() !== state.slot ||
          (!preservarPaginaLocal && this.pagina() !== paginaRemota) ||
          this.diaIdx() !== state.diaIdx;

        // Mantém o estado global real do servidor sempre atualizado. As salas
        // isoladas o repassam intacto ao publicar, sem nunca sobrescrevê-lo.
        this._globaisServidor = {
          slot: state.slot ?? null,
          pagina: paginaRemota,
          diaIdx: state.diaIdx ?? null,
          desde: state.desde ?? 0,
          ativaId: state.ativaId ?? null,
        };
        if (this._salaAtual === null) {
          this.slot.set(state.slot ?? null);
          // Uma troca de página feita agora na grade é a fonte da verdade: não
          // deixa um GET atrasado trazer a página antiga e travar a grade nela.
          this.pagina.set(preservarPaginaLocal ? this.pagina() : paginaRemota);
          this.diaIdx.set(state.diaIdx ?? null);
          this.desde.set(state.desde ?? 0);
        }
        this._removidasServidor = this._normalizarRemovidas(state.removidas);
        const removidas = this._removidasComPendentes();
        this.removidas.set(removidas);
        this.linhas.set(this._normalizarLinhas(state.linhas).filter(l => !removidas.includes(l.id)));
        if (this._salaAtual === null) this.ativaId.set(state.ativaId ?? null);

        if (localChanged) {
          this.mudanca$.next({
            slot: this.slot(),
            pagina: this.pagina(),
            diaIdx: this.diaIdx(),
          });
        }
        if (preservarPaginaLocal && paginaRemota !== this.pagina()) {
          this._pushServerState(true);
        }
      },
      error: () => { },
    });
  }

  private _pushServerState(forcar = false): void {
    if (!this._http) return;
    const http = this._http;
    const local = this._estado();
    const pendentes = Array.from(this._remocoesPendentes);
    const readicoes = Array.from(this._readicoesPendentes);

    const enviar = (estado: LinhaState): void => {
      this._lastServerState = JSON.stringify(estado);
      http.post(this.apiUrl, estado).subscribe({
        next: () => {
          // Libera só o que realmente chegou ao servidor neste envio.
          pendentes.forEach(id => this._remocoesPendentes.delete(id));
          readicoes.forEach(id => this._readicoesPendentes.delete(id));
        },
        error: () => { },
      });
    };

    // Troca de página é local e imediata: publica direto, sem o GET/merge que
    // podia devolver um estado mais antigo e reapagar a página escolhida.
    if (forcar) {
      enviar({ ...local, removidas: this._removidasComPendentes() });
      return;
    }

    // Merge com o que já está no servidor: um cliente que abriu a página antes
    // das linhas serem criadas não pode apagar a lista ao publicar seu estado.
    http.get<LinhaState>(this.apiUrl).subscribe({
      next: (remoto) => {
        this._removidasServidor = this._normalizarRemovidas(remoto.removidas);
        const excluidas = new Set(this._removidasComPendentes());
        const mapa = new Map<string, LinhaItem>();
        for (const l of this._normalizarLinhas(remoto.linhas)) {
          if (!excluidas.has(l.id)) mapa.set(l.id, l);
        }
        for (const l of local.linhas ?? []) {
          if (excluidas.has(l.id)) continue;
          const atual = mapa.get(l.id);
          if (!atual || l.desde >= atual.desde) mapa.set(l.id, l);
        }
        const linhas = Array.from(mapa.values()).slice(-12);
        const removidas = Array.from(excluidas).slice(-50);
        this.linhas.set(linhas);
        this.removidas.set(removidas);
        enviar({ ...local, linhas, removidas });
      },
      error: () => enviar({ ...local, removidas: this._removidasComPendentes() }),
    });
  }

  /** Cria (ou atualiza) uma linha sem torná-la ativa. */
  adicionarLinha(dados: {
    id?: string;
    nome?: string;
    slot: string | null;
    pagina: number;
    diaIdx: number | null;
    cor?: string;
  }): LinhaItem {
    const id = dados.id ?? this._novoId();
    const linha: LinhaItem = {
      id,
      nome: dados.nome ?? this._nomePadrao(dados.slot, dados.pagina, dados.diaIdx),
      slot: dados.slot,
      pagina: dados.pagina,
      diaIdx: dados.diaIdx,
      cor: dados.cor ?? CORES_LINHA[0],
      desde: Date.now(),
    };
    const outras = this.linhas().filter(l => l.id !== id);
    this.linhas.set([...outras, linha].slice(-12));
    if (this.removidas().includes(id)) {
      this.removidas.set(this.removidas().filter(x => x !== id));
    }
    // Recriar uma linha remove a lápide mesmo que ela ainda exista no servidor.
    this._remocoesPendentes.delete(id);
    this._readicoesPendentes.add(id);
    this._pushServerState();
    return linha;
  }

  private _nomePadrao(slot: string | null, pagina: number, diaIdx: number | null): string {
    const dias = ['SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SÁB', 'DOM'];
    const dia = diaIdx !== null && dias[diaIdx] ? dias[diaIdx] : 'HOJE';
    return `P${pagina + 1} · ${dia} ${slot ?? ''}`.trim();
  }

  /** Faz uma linha salva virar a linha que o ao-vivo segue. */
  ativarLinha(id: string): boolean {
    const linha = this.linhas().find(l => l.id === id);
    if (!linha) return false;
    this.ativaId.set(id);
    this.slot.set(linha.slot);
    this.pagina.set(linha.pagina);
    this.diaIdx.set(linha.diaIdx);
    this.desde.set(Date.now());
    this.mudanca$.next({ slot: linha.slot, pagina: linha.pagina, diaIdx: linha.diaIdx });
    this._pushServerState();
    return true;
  }

  /**
   * Usado pela rota /tv/ao-vivo/pagina/:pagina. Se a linha vier de um link
   * compartilhado e não existir no servidor, ela é criada antes de ativar.
   */
  ativarPorRota(pagina: number, slot: string | null, diaIdx: number | null, cor?: string, id?: string): void {
    const existente = id ? this.linhas().find(l => l.id === id) : null;
    if (existente) {
      this.ativarLinha(existente.id);
      return;
    }
    const linha = this.adicionarLinha({
      id: id ?? undefined,
      nome: this._nomePadrao(slot, pagina, diaIdx),
      slot,
      pagina,
      diaIdx,
      cor: cor ?? CORES_LINHA[0],
    });
    this.ativarLinha(linha.id);
  }

  removerLinha(id: string): void {
    this.linhas.set(this.linhas().filter(l => l.id !== id));
    this._readicoesPendentes.delete(id);
    this._remocoesPendentes.add(id);
    if (!this.removidas().includes(id)) {
      this.removidas.set([...this.removidas(), id].slice(-50));
    }
    if (this.ativaId() === id) {
      this.ativaId.set(null);
      this.slot.set(null);
      this.diaIdx.set(null);
      this.desde.set(0);
      this.mudanca$.next({ slot: null, pagina: this.pagina(), diaIdx: null });
    }
    this._pushServerState();
  }

  /** Compatibilidade com os controles antigos da grade (00:00 / dia / horário). */
  definir(slot: string, pagina: number, diaIdx: number): void {
    const linha = this.adicionarLinha({
      id: 'linha-manual',
      nome: this._nomePadrao(slot, pagina, diaIdx),
      slot,
      pagina,
      diaIdx,
      cor: CORES_LINHA[0],
    });
    this.ativaId.set(linha.id);
    this.slot.set(slot);
    this.pagina.set(pagina);
    this.diaIdx.set(diaIdx);
    this.desde.set(Date.now());
    this.mudanca$.next({ slot, pagina, diaIdx });
    this._pushServerState();
  }

  /** A grade registra a página exibida; o player (e outras abas/dispositivos) seguem. */
  acompanharPagina(pagina: number): void {
    if (this.pagina() === pagina) return;
    this.pagina.set(pagina);
    this._paginaLocalAte = Date.now() + 2500;
    // Só a linha vermelha "normal" (linha-manual) acompanha a semana exibida.
    // Linhas criadas têm a própria página e não podem ser deslocadas quando o
    // usuário apenas troca de semana na grade.
    const ativa = this.linhaAtiva();
    if (ativa?.id === 'linha-manual') {
      this.linhas.set(this.linhas().map(l => l.id === ativa.id ? { ...l, pagina } : l));
    }
    // Publica a nova página antes de qualquer polling poder devolver a antiga.
    this._pushServerState(true);
  }

  limpar(): void {
    // Limpa a posição manual da linha, mas MANTÉM a página: a página é a da
    // grade e não tem a ver com a linha manual (zerá-la deixava o player na 0).
    const pagina = this.pagina();
    // A linha "manual" representava só o último clique em horário/dia; "Agora"
    // a desfaz. As linhas criadas pelo gerador permanecem salvas.
    if (this.linhas().some(l => l.id === 'linha-manual')) {
      this.linhas.set(this.linhas().filter(l => l.id !== 'linha-manual'));
      this._readicoesPendentes.delete('linha-manual');
      this._remocoesPendentes.add('linha-manual');
      if (!this.removidas().includes('linha-manual')) {
        this.removidas.set([...this.removidas(), 'linha-manual']);
      }
    }
    this.ativaId.set(null);
    this.slot.set(null);
    this.pagina.set(pagina);
    this.diaIdx.set(null);
    this.desde.set(0);
    this.mudanca$.next({ slot: null, pagina, diaIdx: null });
    // As linhas criadas continuam salvas; "Agora" só volta a seguir o relógio.
    this._pushServerState();
  }

  resetarSeNecessario(): void {
    if (this.slot() && Date.now() - this.desde() > 5 * 60 * 1000) {
      this.limpar();
    }
  }

  fracaoBloco(): number {
    if (this.slot()) return 0;
    const now = new Date();
    const minutos = now.getMinutes();
    return (minutos % 30) / 30;
  }

  segundosDentroBloco(): number {
    if (this.slot()) return 0;
    const now = new Date();
    return (now.getMinutes() % 30) * 60;
  }
}
