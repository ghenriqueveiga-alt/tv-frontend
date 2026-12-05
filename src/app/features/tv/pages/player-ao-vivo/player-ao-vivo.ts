import { Component, signal, computed, inject, OnInit, OnDestroy, ViewChild, viewChild, ElementRef, effect, untracked, input, booleanAttribute, output } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { TvService, BlocoOutput, ProgramaDetalhe } from '../../services/tv.service';
import { LinhaVermelhaService, LinhaItem, PosicaoLinha, posicaoLinha } from '../../services/linha-vermelha.service';
import { PlayerService } from '../../../player/services/player.service';
import { PlayerQualityService } from '../../services/player-quality.service';
import { AuthService } from '../../../../core/services/auth.service';
import { AuthModalMode, AuthModalService } from '../../../../core/services/auth-modal.service';
import { ServerTimeService } from '../../../../core/services/server-time.service';
import { Subscription, forkJoin } from 'rxjs';
import { PropagandaService, PropagandaOutput, PropagandaPosicaoCode } from '../../services/propaganda.service';
import { duracaoPacote, inicioSlot, limparCacheMultiEp, pacoteBloco } from '../../utils/multi-episodio';
import { environment } from '../../../../../environments/environment';
import { qrDataUrl as gerarQrDataUrl } from '../../../../core/utils/qr';
import { pagarComCarteira } from '../../../../core/utils/carteira';
import { TvChatComponent } from '../../components/chat/chat';
import { CHAT_SALA_GERAL } from '../../services/chat.service';

interface EpisodioInfo {
  aId: number;
  aNumero: number | null;
  aTemporada: number | null;
  aParte: number | null;
  aTitulo: string | null;
  aDuracao?: string | null;
  aArquivoId?: number | null;
}

/** Janela de propaganda do intervalo: metade do tempo livre centrada na soma
 *  das durações. `gapTotal` é congelado no momento em que o slate abre. */
interface AdWindow {
  gapTotal: number;
  winStart: number;
  winEnd: number;
  itens: PropagandaOutput[];
}

/** Moeda exibida nos QR codes laterais da TV. */
interface DonationCoin {
  key: string;
  name: string;
  symbol: string;
  color: string;
  address: string;
}

@Component({
  selector: 'app-player-ao-vivo',
  imports: [TvChatComponent],
  templateUrl: './player-ao-vivo.html',
  styleUrl: './player-ao-vivo.css',
})
export class PlayerAoVivo implements OnInit, OnDestroy {

  readonly tvService = inject(TvService);
  readonly linhaService = inject(LinhaVermelhaService);
  readonly playerService = inject(PlayerService);
  readonly playerQuality = inject(PlayerQualityService);
  readonly auth = inject(AuthService);
  readonly authModal = inject(AuthModalService);
  readonly serverTime = inject(ServerTimeService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  /** Linha da rota canônica `/tv/ao-vivo/linha/:id`. O player/chat desta
   *  página são uma sala isolada: o estado que vale aqui vem da rota, nunca
   *  da linha "ativa" global (que outra aba pode trocar a qualquer momento). */
  private readonly rotaLinhaId = this.route.snapshot.paramMap.get('id');
  private readonly rotaQuery = this.route.snapshot.queryParamMap;
  /** Em `/pagina/:pagina?linha=...` a sala também é isolada pela query.
   *  Signal para os `computed` (chat/título/removida) reagirem à navegação
   *  entre linhas na mesma aba — o Angular reutiliza o componente. */
  private readonly idSala = signal<string | null>(this.rotaLinhaId ?? this.rotaQuery.get('linha'));
  private readonly rotaLinhaFallback: LinhaItem | null = this.idSala()
    ? {
        id: this.idSala()!,
        nome: 'LINHA',
        slot: this.rotaQuery.get('slot'),
        pagina: Math.max(
          0,
          parseInt(this.rotaQuery.get('pagina') ?? this.route.snapshot.paramMap.get('pagina') ?? '0', 10) || 0,
        ),
        diaIdx: this.rotaQuery.get('dia') !== null && this.rotaQuery.get('dia') !== ''
          ? Number(this.rotaQuery.get('dia'))
          : null,
        cor: this.rotaQuery.get('cor') ?? '',
        desde: 0,
      }
    : null;

  /** Linha da sala; `null` quando não há id ou quando ele foi removido
   *  (uma aba antiga/bookmark não pode ressuscitar a linha). */
  private linhaDestaSala(): LinhaItem | null {
    const id = this.idSala();
    if (!id || this.linhaService.removidas().includes(id)) return null;
    return this.linhaService.linhas().find(l => l.id === id) ?? this.rotaLinhaFallback;
  }

  /** Linha da rota foi removida do catálogo compartilhado. */
  readonly linhaRemovida = computed(() => {
    const id = this.idSala();
    return !!id && this.linhaService.removidas().includes(id);
  });

  /** Cada linha tem chat próprio: a sala segue SEMPRE a linha da rota. */
  readonly chatSala = computed(() => this.idSala() ?? CHAT_SALA_GERAL);
  readonly chatTitulo = computed(() => {
    const linha = this.linhaDestaSala();
    return linha ? `CHAT · ${linha.nome}` : 'CHAT AO VIVO';
  });

  /** Menu do usuário no header da TV. */
  readonly menuUsuarioAberto = signal(false);
  private readonly menuDocClickHandler = (ev: MouseEvent) => {
    const alvo = ev.target as HTMLElement | null;
    if (alvo?.closest?.('.tv-user-menu')) return;
    this.menuUsuarioAberto.set(false);
  };
  private readonly menuKeyHandler = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') this.menuUsuarioAberto.set(false);
  };
  private _linhaSub?: Subscription;
  private paramSub?: Subscription;
  /** Última página usada no cascata de deslocamentos (recalcula se mudar). */
  private _lastPagina = -1;
  private _ultimaAssinaturaSala = '';

  // ---- QR codes laterais (3 de cada lado da tela) ----
  readonly qrDataUrl = gerarQrDataUrl;
  readonly donationCoins: DonationCoin[] = [
    { key: 'bitcoin', name: 'Bitcoin', symbol: '₿', color: '#f7931a', address: environment.donations.bitcoin },
    { key: 'ethereum', name: 'Ethereum', symbol: 'Ξ', color: '#627eea', address: environment.donations.ethereum },
    { key: 'binance', name: 'BNB Chain', symbol: 'B', color: '#f0b90b', address: environment.donations.binance },
    { key: 'solana', name: 'Solana', symbol: 'S', color: '#9945ff', address: environment.donations.solana },
    { key: 'polygon', name: 'Polygon', symbol: 'P', color: '#8247e5', address: environment.donations.polygon },
    { key: 'monero', name: 'Monero', symbol: 'XMR', color: '#ff6600', address: environment.donations.monero },
  ];
  readonly qrEsquerda = this.donationCoins.slice(0, 3);
  readonly qrDireita = this.donationCoins.slice(3);
  readonly avisoCarteira = signal<string | null>(null);
  readonly copiedAddress = signal<string | null>(null);
  private avisoTimer: any = null;
  private copyTimer: any = null;

  /**
   * Altura real da área do navegador. `dvh` resolve no Chromium, mas Some
   * builds do Firefox/Tor não o reconhecem e caem no aspect-ratio da tela —
   * daí o valor vindo do próprio `innerHeight`, atualizado a cada resize.
   */
  readonly alturaViewport = signal(typeof window === 'undefined' ? 0 : window.innerHeight);
  private readonly aoRedimensionar = () => this.alturaViewport.set(window.innerHeight);

  enderecoCurto(coin: DonationCoin): string {
    if (!coin.address) return 'CONFIGURAR';
    return `${coin.address.slice(0, 6)}…${coin.address.slice(-4)}`;
  }

  /** Clique no QR: abre a carteira quando possível; senão copia o endereço. */
  async aoClicarQr(coin: DonationCoin): Promise<void> {
    if (!coin.address) {
      this.mostrarAviso(`${coin.name} ainda não foi configurado.`);
      return;
    }
    const resultado = await pagarComCarteira(coin.address, coin.key);
    this.mostrarAviso(resultado.motivo);
    if (!resultado.ok) this.copiarEndereco(coin);
  }

  copiarEndereco(coin: DonationCoin): void {
    const texto = coin.address;
    if (!texto) return;

    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(texto).catch(() => this.copiarFallback(texto));
    } else {
      this.copiarFallback(texto);
    }

    this.copiedAddress.set(coin.key);
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => this.copiedAddress.set(null), 2000);
  }

  private copiarFallback(texto: string): void {
    const textarea = document.createElement('textarea');
    textarea.value = texto;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    try { document.execCommand('copy'); } catch { /* clipboard indisponível */ }
    document.body.removeChild(textarea);
  }

  private mostrarAviso(mensagem: string): void {
    this.avisoCarteira.set(mensagem);
    if (this.avisoTimer) clearTimeout(this.avisoTimer);
    this.avisoTimer = setTimeout(() => this.avisoCarteira.set(null), 5000);
  }

  private nowDate(): Date {
    return this.serverTime.ready() ? this.serverTime.now() : new Date();
  }

  /** Posição ATUAL da linha da sala: ela caminha pela grade (próximo bloco a
   *  cada :00/:30, e depois o dia seguinte), sempre determinística a partir de
   *  `desde`. A grade usa o mesmo helper. `null` fora da rota de linha. */
  private posicaoDaLinha(): PosicaoLinha | null {
    const linha = this.linhaDestaSala();
    if (!linha) return null;
    return posicaoLinha(linha, this.currentTime().getTime());
  }

  /** Estado da sala desta aba. Fora da rota de linha, continua seguindo o
   *  estado global (compatibilidade com `/tv/ao-vivo/pagina/:pagina`). */
  slotSala(): string | null {
    if (!this.idSala()) return this.linhaService.slot();
    return this.posicaoDaLinha()?.slot ?? this.linhaDestaSala()?.slot ?? null;
  }

  private diaSala(): number | null {
    if (!this.idSala()) return this.linhaService.diaIdx();
    return this.posicaoDaLinha()?.diaIdx ?? this.linhaDestaSala()?.diaIdx ?? null;
  }

  private paginaSala(): number {
    if (!this.idSala()) return this.linhaService.pagina();
    return this.linhaDestaSala()?.pagina ?? 0;
  }

  private desdeSala(): number {
    if (!this.idSala()) return this.linhaService.desde();
    return this.linhaDestaSala()?.desde ?? 0;
  }

  /**
   * Página vigente do player: vem da linha da sala (ou do estado global nas
   * rotas antigas). A grade navega por semanas de forma independente.
   */
  private paginaAlvo(): number {
    return this.paginaSala();
  }

  @ViewChild('videoPlayer') videoRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('playerWrap') wrapRef!: ElementRef<HTMLDivElement>;

  /** Quantidade de linhas que cabem na lista "Próximos", medida no DOM. */
  readonly listCapacity = signal(12);
  private readonly fillListRef = viewChild<ElementRef<HTMLDivElement>>('fillList');
  private readonly infoSectionRef = viewChild<ElementRef<HTMLElement>>('infoSection');
  private readonly _fillListObserver = effect((onCleanup) => {
    const lista = this.fillListRef()?.nativeElement;
    const secao = this.infoSectionRef()?.nativeElement;
    const aside = lista?.closest('aside') as HTMLElement | null;
    if (!lista || !secao || !aside) return;

    let ro: ResizeObserver | null = null;
    const medir = () => {
      // Observa também os filhos da seção: a altura natural dela muda quando
      // o conteúdo renderiza (imagem, grade), nem sempre alterando o box dela.
      if (ro) for (const filho of Array.from(secao.children)) ro.observe(filho);

      const ultimo = secao.lastElementChild as HTMLElement | null;
      if (!ultimo) return;
      const cs = getComputedStyle(secao);
      // Altura NATURAL da seção. O grid estica a seção até a altura da linha, e
      // a linha pode ser puxada pelo próprio aside que contém a lista — medir o
      // box da seção (ou da lista) criaria realimentação e só cresceria.
      // "ultimo.bottom - topo" já inclui borda superior + padding superior;
      // falta somar borda e padding inferiores para ter a border-box natural.
      const alturaSecao =
        ultimo.getBoundingClientRect().bottom -
        secao.getBoundingClientRect().top +
        (parseFloat(cs.paddingBottom) || 0) +
        (parseFloat(cs.borderBottomWidth) || 0) +
        (parseFloat(getComputedStyle(ultimo).marginBottom) || 0);

      // Coluna única (abaixo de 1024px) os cards ficam empilhados: não existe
      // irmão para igualar, então a altura viria do próprio conteúdo e a lista
      // nunca diminuiria (chegando a 35 itens em ~500px). Aí o teto passa a ser
      // a tela. Em duas colunas nada muda: a linha é dirigida pela seção.
      const grid = secao.parentElement;
      const trilhas = grid
        ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length
        : 1;
      const alturaUtil =
        trilhas > 1 ? alturaSecao : Math.min(alturaSecao, window.innerHeight * 0.8);

      // Parte do aside que não é a lista (transmissão + gaps + título/paddings).
      // É constante: não depende nem da linha do grid nem da altura da lista.
      const rAside = aside.getBoundingClientRect();
      const rLista = lista.getBoundingClientRect();
      const overhead = rAside.height - rLista.height;

      const itens = Array.from(lista.children) as HTMLElement[];
      if (itens.length === 0) return;
      const r0 = itens[0].getBoundingClientRect();
      const alt = r0.height;
      if (!alt) return;
      // Passo = altura da linha + o margin-top de 0.25rem do space-y-1.
      const passo = itens.length > 1 ? itens[1].getBoundingClientRect().top - r0.top : alt + 4;
      if (!passo) return;

      // Tudo em medidas fracionárias (offsetHeight arredonda para inteiro e
      // faria o cálculo perder ~1px, deixando uma linha a menos). O epsilon
      // cobre apenas o ruído de ponto flutuante da subtração.
      const disponivel = Math.max(0, alturaUtil - overhead + 0.01);
      this.listCapacity.set(Math.max(1, Math.floor((disponivel - alt) / passo) + 1));
    };

    ro = new ResizeObserver(medir);
    ro.observe(lista);
    ro.observe(aside);
    medir();
    // O teto de altura usa a viewport, que não redimensiona nenhum dos elementos
    // observados (a página rola) — sem isto, mudar a ALTURA da janela não
    // recalcularia a lista.
    window.addEventListener('resize', medir);
    onCleanup(() => {
      window.removeEventListener('resize', medir);
      ro?.disconnect();
    });
  });

  readonly isPlaying = signal(true);
  readonly isMuted = signal(false);
  readonly tileMode = input(false, { transform: booleanAttribute });
  /** Mosaico: avisa quando o som do tile é ligado, para calar os demais tiles. */
  readonly somTileLigado = output<boolean>();
  readonly volume = signal(1);
  readonly videoEnded = signal(false);

  private tuneInAt = 0;
  private liveBase = 0;
  private suppressSeekGuard = false;
  private arquivoAtual: number | null = null;
  /** Segundos cortados no servidor (`inicio`): o <video> conta a partir de 0. */
  private streamOffset = 0;
  /** Contador que força uma URL nova ao reabrir o stream transcodificado. */
  private _streamNonce = 0;

  /** Qualidade global mudou: remonta a URL do vídeo sem recarregar a página. */
  private readonly _qualidadeObserver = effect(() => {
    const versao = this.playerQuality.versao();
    const arquivoId = this.arquivoAtual;
    if (versao === 0 || arquivoId == null) return;
    untracked(() => this.setStreamUrl(arquivoId));
  });

  readonly loading = signal(true);
  readonly currentTime = signal(this.nowDate());
  readonly currentBloco = signal<BlocoOutput | null>(null);
  readonly currentEpisodio = signal<EpisodioInfo | null>(null);
  readonly videoUrl = signal<string | null>(null);
  /** O elemento <video> está buscando/bufferizando (evita tela preta sem contexto). */
  readonly videoLoading = signal(false);
  /** Último erro do elemento <video>, em texto amigável (null = sem erro). */
  readonly videoError = signal<string | null>(null);
  readonly seekSeconds = signal(0);
  readonly isReprise = signal(false);
  readonly waitSeconds = signal(0);
  readonly waitingForNext = signal(false);
  readonly programaDetalhe = signal<ProgramaDetalhe | null>(null);
  readonly programaErro = signal(false);
  readonly isFullscreen = signal(false);
  private initialSeekOffset = 0;
  readonly showFsUi = signal(true);
  readonly dismissed = signal(false);
  readonly uiHidden = computed(
    () => (this.isFullscreen() && !this.showFsUi()) || (!this.isFullscreen() && this.dismissed()),
  );

  /** Fullscreen pode vir da API padrão ou dos prefixos usados por WebKit/Gecko. */
  private get fullscreenElement(): Element | null {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      mozFullScreenElement?: Element | null;
    };
    return document.fullscreenElement
      ?? doc.webkitFullscreenElement
      ?? doc.mozFullScreenElement
      ?? null;
  }

  /**
   * Celular/tablet: não existe "mouse em cima" de verdade. Sem isso o OSD
   * (faixa com volume e AO VIVO) nascia aberto e nunca saía da tela.
   */
  private readonly coarsePointer =
    typeof window !== 'undefined' &&
    !!window.matchMedia &&
    window.matchMedia('(hover: none), (pointer: coarse)').matches;

  private fsIdleTimer: any;
  /** Timer que detecta Fullscreen API bloqueada (ex.: browser embutido/Electron). */
  private fsAttemptTimer: any;
  /** true quando usamos o fallback CSS porque o navegador não entrou em fullscreen. */
  private fsFallbackAtivo = false;
  /** Invalida callbacks de uma tentativa de fullscreen já abandonada. */
  private fsTentativa = 0;
  /** Esconde sozinho o OSD aberto por toque (dedo não dispara mouseleave). */
  private touchIdleTimer: any;
  private lastMouseX = -1;
  private lastMouseY = -1;
  private readonly docClickHandler = (ev: MouseEvent) => {
    if (this.isFullscreen()) return;
    const t = ev.target as HTMLElement | null;
    if (t && t.closest && t.closest('.tv-screen')) return;
    this.dismissed.set(true);
  };

  /** No fallback, o Escape precisa sair — o nativo já é tratado pelo navegador. */
  private readonly keyDownHandler = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && this.fsFallbackAtivo) {
      ev.preventDefault();
      this.sairFullscreenFallback();
    }
  };

  private readonly fsChangeHandler = () => {
    const nativo = !!this.fullscreenElement;
    // Se o nativo entrou depois do fallback, remove a classe CSS e mantém o
    // estado ligado — não queremos duas camadas de tela cheia ao mesmo tempo.
    if (nativo && this.fsFallbackAtivo) this.removerClasseFallback();
    const fs = nativo || this.fsFallbackAtivo;
    this.isFullscreen.set(fs);
    this.lastMouseX = -1;
    this.lastMouseY = -1;
    if (fs) {
      // Mostra a barra ao entrar: se ela nascer escondida, o botão de sair
      // da tela cheia fica inalcançável (principalmente no toque).
      this.showFsUi.set(true);
      this.scheduleFsHide();
    } else {
      this.showFsUi.set(true);
      this.dismissed.set(false);
      if (this.fsIdleTimer) clearTimeout(this.fsIdleTimer);
    }
  };

  private programaCache = new Map<number, ProgramaDetalhe>();
  private lastDetalheProgramaId = 0;
  private _lastOverrideSlot: string | null = null;
  private _suppressAutoPlay = false;
  private _endedProgramId: number | null = null;
  /** Episódio do qual o vídeo carregado veio (detecta troca de página na grade). */
  private _videoEpId: number | null = null;
  /** Reposições por fim prematuro do stream (MP4 fragmentado sem duração). */
  private _endedRecoverCount = 0;
  private _endedRecoverAtPos = 0;

  // ---- Sincronização da "borda ao vivo" e recuperação de travamento ----
  /** Último salto de sincronização (evita salto em cadeia). */
  private lastEdgeSyncAt = 0;
  /** Momento da última mudança real de posição do vídeo. */
  private lastProgressAt = 0;
  private lastProgressPos = -1;
  /** Último fim de buffer observado: dados chegando = progresso (rede lenta). */
  private lastBufferedEnd = 0;
  private recoverAttempts = 0;
  private nextRecoverAt = 0;
  /** O vídeo já andou alguma coisa (distingue primeira carga de travamento). */
  private videoStarted = false;
  /** Para onde recuar quando o vídeo é recarregado (em vez do offset do bloco). */
  private recoverySeek: number | null = null;
  /** Próximo `loadeddata` é o primeiro do vídeo: aplica o offset do bloco. */
  private initialLoadPending = false;

  private _timerInterval: any;

  readonly dias = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
  readonly diasAbrev = ['SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SÁB', 'DOM'];

  private diaAlvo(): { dia: string; diaIdx: number } {
    const now = this.currentTime();
    const dayNum = this.serverTime.ready() ? this.serverTime.getDayOfWeek() : now.getDay();
    const nowIdx = dayNum === 0 ? 6 : dayNum - 1;
    const ovDia = this.slotSala() !== null ? this.diaSala() : null;
    const idx = ovDia ?? nowIdx;
    return { dia: this.dias[idx], diaIdx: idx };
  }

  get linhaDiaAbrev(): string {
    const ov = this.slotSala() !== null ? this.diaSala() : null;
    if (ov === null || ov === undefined) return '';
    return this.diasAbrev[ov] ?? '';
  }

  private allEpisodiosMap = new Map<number, EpisodioInfo[]>();
  private diasProgramaMap = new Map<number, number[]>();
  private deslocamentos: { programaId: number; pagina: number; dia: number }[] = [];
  private blocos: BlocoOutput[] = [];
  private readonly EPISODES_PER_PAGE = 5;

  private readonly cavaleirosOrder = [58, 56, 57, 55, 63, 61, 60, 59];
  private readonly dragonBallOrder = [30, 34, 32, 33, 82, 31];
  private readonly avatarOrder = [7, 8];
  private readonly bakiOrder = [10, 9];
  private readonly digimonOrder = [22, 26, 23, 25, 28, 27, 24];
  private readonly medabotsOrder = [47, 48];
  private readonly bokuOrder = [13, 14];

  private isCavaleiros19Horario(b: BlocoOutput): boolean { return b.aHorario?.substring(0,5)==='19:00' && this.cavaleirosOrder.includes(b.aPrograma?.aId ?? -1); }
  private isDragonBall18Horario(b: BlocoOutput): boolean { return b.aHorario?.substring(0,5)==='18:00' && this.dragonBallOrder.includes(b.aPrograma?.aId ?? -1); }
  private isAvatar11Horario(b: BlocoOutput): boolean { return b.aHorario?.substring(0,5)==='11:00' && this.avatarOrder.includes(b.aPrograma?.aId ?? -1); }
  private isBaki21Horario(b: BlocoOutput): boolean { return b.aHorario?.substring(0,5)==='21:00' && this.bakiOrder.includes(b.aPrograma?.aId ?? -1); }
  private isDigimon1230Horario(b: BlocoOutput): boolean { return b.aHorario?.substring(0,5)==='12:30' && this.digimonOrder.includes(b.aPrograma?.aId ?? -1); }
  private isMedabots1130Horario(b: BlocoOutput): boolean { return b.aHorario?.substring(0,5)==='11:30' && this.medabotsOrder.includes(b.aPrograma?.aId ?? -1); }
  private isBokuWeekend18Horario(b: BlocoOutput): boolean { const h=b.aHorario?.substring(0,5); return (h==='18:00'||h==='18:30') && this.bokuOrder.includes(b.aPrograma?.aId ?? -1) && this.isFimDeSemana(b.aDiaSemanaDesc ?? ''); }
  private getFlatEpisodes(order: number[]): EpisodioInfo[] { const flat: EpisodioInfo[]=[]; for(const pid of order){ const eps=this.allEpisodiosMap.get(pid); if(eps) flat.push(...eps);} return flat; }
  private getDisplayProgramaForLive(bloco: BlocoOutput, diaIdx: number): { aId: number; aNome: string } | null {
    const tryFlat = (order: number[], progNames: Record<number,string>) => {
      const flat = this.getFlatEpisodes(order);
      if(flat.length===0) return null;
      const diasQ = this.diasProgramaMap.get(order[0]) ?? [];
      const dayPos = diasQ.indexOf(diaIdx);
      if(dayPos<0) return null;
      const idx = ((dayPos + this.paginaAlvo()*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length;
      const ep=flat[idx];
      for(const pid of order){ const eps=this.allEpisodiosMap.get(pid); if(eps && eps.includes(ep)){ const prog=this.blocos.find(b=>b.aPrograma?.aId===pid)?.aPrograma; if(prog) return prog as any; return {aId: pid, aNome: progNames[pid]??bloco.aPrograma!.aNome} as any; } }
      return null;
    };
    if(this.isBokuWeekend18Horario(bloco)){
      const wk=this.blocos.filter(b=>b.aPrograma?.aId===bloco.aPrograma!.aId && this.normalizeDia(b.aDiaSemanaDesc??'')===this.normalizeDia(this.dias[diaIdx])) .sort((a,b)=>(a.aHorario??'').localeCompare(b.aHorario??'')); const numSlots=wk.length||4; const slotOffset=wk.findIndex(b=>b.aId===bloco.aId); const flat=this.getFlatEpisodes(this.bokuOrder); if(flat.length===0) return bloco.aPrograma as any; const idx=((this.paginaAlvo()*numSlots+slotOffset)%flat.length+flat.length)%flat.length; const ep=flat[idx]; for(const pid of this.bokuOrder){ const eps=this.allEpisodiosMap.get(pid); if(eps && eps.includes(ep)){ const prog=this.blocos.find(b=>b.aPrograma?.aId===pid)?.aPrograma; if(prog) return prog as any; const names: Record<number,string>={13:'Buko no Hero',14:'Buko no Hero - Illegals - Legendado'}; return {aId:pid,aNome:names[pid]??bloco.aPrograma!.aNome} as any; } } return bloco.aPrograma as any;
    }
    if(this.isMedabots1130Horario(bloco)){ const r=tryFlat(this.medabotsOrder,{47:'Medabots',48:'Medabots - Spirits'}); if(r) return r; }
    if(this.isDigimon1230Horario(bloco)){ const r=tryFlat(this.digimonOrder,{22:'Digimon - Adventure',26:'Digimon - Tamers',23:'Digimon - Frontier',25:'Digimon - Savers',28:'Digimon - Xros Wars - Legendado',27:'Digimon - Universe - Appli Monsters - Legendado',24:'Digimon - Ghost Game - Legendado'}); if(r) return r; }
    if(this.isBaki21Horario(bloco)){ const diasQ=this.diasProgramaMap.get(9)??this.diasProgramaMap.get(10)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos>=0){ const flat=this.getFlatEpisodes(this.bakiOrder); const idx=((dayPos+this.paginaAlvo()*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length; const ep=flat[idx]; for(const pid of this.bakiOrder){ const eps=this.allEpisodiosMap.get(pid); if(eps&&eps.includes(ep)){ const prog=this.blocos.find(b=>b.aPrograma?.aId===pid)?.aPrograma; if(prog) return prog as any; const names: Record<number,string>={10:'Baki - O Campeão',9:'Baki - Hanma'}; return {aId:pid,aNome:names[pid]??bloco.aPrograma!.aNome} as any; } } } }
    if(this.isAvatar11Horario(bloco)){ const r=tryFlat(this.avatarOrder,{7:'Avatar - Aang',8:'Avatar - Korra'}); if(r) return r; }
    if(this.isCavaleiros19Horario(bloco)){ const r=tryFlat(this.cavaleirosOrder,{58:'Os Cavaleiros do Zodíaco - Guerra Galática',56:'Os Cavaleiros do Zodíaco - Cavaleiros de Prata',57:'Os Cavaleiros do Zodíaco - Doze Casas',55:'Os Cavaleiros do Zodíaco - Asgard',63:'Os Cavaleiros do Zodíaco - Poseidon',61:'Os Cavaleiros do Zodíaco - Hades - Santuário',60:'Os Cavaleiros do Zodíaco - Hades - Inferno',59:'Os Cavaleiros do Zodíaco - Hades - Elísio'}); if(r) return r; }
    if(this.isDragonBall18Horario(bloco)){ const r=tryFlat(this.dragonBallOrder,{30:'Dragon Ball',34:'Dragon Ball Z',32:'Dragon Ball GT',33:'Dragon Ball Super',82:'Super Dragon Ball Heroes - Legendado',31:'Dragon Ball Daima - Legandado'}); if(r) return r; }
    return bloco.aPrograma as any;
  }

  private normalizeDia(d: string): string {
    return d.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  private isFimDeSemana(dia: string): boolean {
    const idx = this.dias.indexOf(dia);
    return idx === 5 || idx === 6;
  }

  private addTime(time: string, addMin: number): string {
    const [h, m] = time.split(':').map(Number);
    let total = h * 60 + m + addMin;
    total = ((total % (24 * 60)) + 24 * 60) % (24 * 60);
    const nh = Math.floor(total / 60).toString().padStart(2, '0');
    const nm = (total % 60).toString().padStart(2, '0');
    return `${nh}:${nm}`;
  }

  private contarDeslocamentosAntes(programaId: number, pagina: number, diaIdx: number): number {
    let n = 0;
    for (const e of this.deslocamentos) {
      if (e.programaId !== programaId) continue;
      if (e.pagina < pagina || (e.pagina === pagina && e.dia < diaIdx)) n++;
    }
    return n;
  }

  private computeSlipCascade(paginaAlvo: number): void {
    this.deslocamentos = [];
    const dbByDayTime = new Map<string, BlocoOutput[]>();
    for (const b of this.blocos) {
      if (b.aStatusCode !== 'AT' || !b.aDiaSemanaDesc || !b.aHorario) continue;
      const key = `${this.normalizeDia(b.aDiaSemanaDesc)}|${b.aHorario.substring(0, 5)}`;
      if (!dbByDayTime.has(key)) dbByDayTime.set(key, []);
      dbByDayTime.get(key)!.push(b);
    }
    const horarios = [...new Set(
      this.blocos.filter(b => b.aHorario).map(b => b.aHorario!.substring(0, 5))
    )].sort((a, b) => a.localeCompare(b));
    const slipRun = new Map<number, number>();
    const contados = new Set<string>();
    for (let p = 0; p <= paginaAlvo; p++) {
    slipRun.clear();
    for (const dia of this.dias) {
      const dIdx = this.dias.indexOf(dia);
      if (this.isFimDeSemana(dia)) continue;
      for (const t of horarios) {
        const cellBlocos = dbByDayTime.get(`${this.normalizeDia(dia)}|${t}`);
        if (!cellBlocos) continue;
        for (const bloco of cellBlocos) {
          if (!bloco.aPrograma || bloco.aHorario?.substring(0, 5) !== t) continue;
          const eps = this.allEpisodiosMap.get(bloco.aPrograma.aId);
          const diasQ = this.diasProgramaMap.get(bloco.aPrograma.aId);
          if (!eps || eps.length === 0 || !diasQ || diasQ.length === 0) continue;
          const dayPos = diasQ.indexOf(dIdx);
          if (dayPos < 0) continue;
          const slip = slipRun.get(bloco.aPrograma.aId) ?? 0;
          // Fim de semana mantém o índice antigo (um card por célula, sem
          // empacotamento); de segunda a sexta o bloco consome o que exibe.
          const base = this.isFimDeSemana(dia)
            ? dayPos + p * this.EPISODES_PER_PAGE
            : inicioSlot(`ep-${bloco.aPrograma.aId}`, eps, p, dayPos, diasQ.length || this.EPISODES_PER_PAGE);
          const idx = (((base - slip) % eps.length) + eps.length) % eps.length;
          const ep = eps[idx];
          if (!ep || !ep.aDuracao || this.parseDurationSec(ep.aDuracao) <= 30 * 60) continue;
          const need = Math.ceil(this.parseDurationSec(ep.aDuracao) / (30 * 60));
          for (let s = 1; s < need; s++) {
            const ct = this.addTime(t, s * 30);
            if (ct <= t) continue;
            const atSlot = dbByDayTime.get(`${this.normalizeDia(dia)}|${ct}`);
            if (!atSlot) continue;
            for (const disp of atSlot) {
              if (!disp.aPrograma || disp.aId === bloco.aId) continue;
              const ck = `${p}|${dIdx}|${disp.aId}`;
              if (contados.has(ck)) continue;
              contados.add(ck);
              this.deslocamentos.push({ programaId: disp.aPrograma.aId, pagina: p, dia: dIdx });
              slipRun.set(disp.aPrograma.aId, (slipRun.get(disp.aPrograma.aId) ?? 0) + 1);
            }
          }
        }
      }
    }
    }
  }

  private parseDurationSec(duracao: string | null): number {
    if (!duracao) return 0;
    const p = duracao.split(':');
    if (p.length !== 3) return 0;
    return (parseInt(p[0]) || 0) * 3600 + (parseInt(p[1]) || 0) * 60 + (parseInt(p[2]) || 0);
  }

  private isMultiBloco(ep: EpisodioInfo | null): boolean {
    if (!ep) return false;
    const sec = this.parseDurationSec(ep.aDuracao ?? null);
    return sec > 30 * 60;
  }

  private effectiveDayIdx(): number {
    const ovDia = this.slotSala() !== null ? this.diaSala() : null;
    if (ovDia !== null && ovDia !== undefined) return ovDia;
    const now = this.currentTime();
    return now.getDay() === 0 ? 6 : now.getDay() - 1;
  }

  private slotsForEpisode(ep: EpisodioInfo): number {
    const sec = this.parseDurationSec(ep.aDuracao ?? null);
    return Math.max(1, Math.ceil(sec / (30 * 60)));
  }

  private slotIndex(): number {
    if (!this.isMultiBloco(this.currentEpisodio())) return 0;
    const bloco = this.currentBloco();
    if (!bloco?.aPrograma) return 0;
    const dayIdx = this.effectiveDayIdx();
    const dia = this.dias[dayIdx];
    const sameDay = this.blocos
      .filter(b => b.aDiaSemanaDesc === dia && b.aPrograma?.aId === bloco.aPrograma!.aId && b.aHorario)
      .sort((a, b) => (a.aHorario ?? '').localeCompare(b.aHorario ?? ''));
    const idx = sameDay.findIndex(b => b.aId === bloco.aId);
    if (idx < 0) return 0;
    let pos = 0;
    for (let j = idx - 1; j >= 0; j--) {
      if (sameDay[j].aPrograma?.aId === bloco.aPrograma!.aId) pos++;
      else break;
    }
    return pos;
  }

  private getTopFreeSeconds(): number {
    const ep = this.currentEpisodio();
    if (!ep) return 0;
    if (this.isMultiBloco(ep)) {
      if (this.slotIndex() !== 0) return 0;
      const totalSec = this.parseDurationSec(ep.aDuracao ?? null);
      const slots = this.slotsForEpisode(ep);
      const totalSlotSec = slots * 30 * 60;
      const livre = Math.max(0, totalSlotSec - totalSec);
      return Math.floor(livre / 2);
    }
    const sec = this.parseDurationSec(ep.aDuracao ?? null);
    const livre = 30 * 60 - sec;
    if (livre <= 0) return 0;
    return Math.floor(livre / 2);
  }

  private getBottomFreeSeconds(): number {
    const ep = this.currentEpisodio();
    if (!ep) return 0;
    if (this.isMultiBloco(ep)) {
      if (this.slotIndex() !== this.slotsForEpisode(ep) - 1) return 0;
      const totalSec = this.parseDurationSec(ep.aDuracao ?? null);
      const slots = this.slotsForEpisode(ep);
      const totalSlotSec = slots * 30 * 60;
      const livre = Math.max(0, totalSlotSec - totalSec);
      return Math.ceil(livre / 2);
    }
    const sec = this.parseDurationSec(ep.aDuracao ?? null);
    const livre = 30 * 60 - sec;
    if (livre <= 0) return 0;
    return Math.ceil(livre / 2);
  }

  ngOnInit(): void {
    window.addEventListener('resize', this.aoRedimensionar);
    this.playerQuality.iniciar();

    // Rota canônica da linha: cada sala lê APENAS o id/página/slot/dia da
    // própria URL (ou do catálogo compartilhado). Nunca ativa a linha no
    // estado global — isso é o que fazia uma aba trocar o player da outra.
    const idInicial = this.idSala();
    if (idInicial) {
      this.linhaService.ativarSala(idInicial);
      const tentarLocalizar = () => {
        // Linha removida tem lápide: nunca recriar (senão a remoção "volta"
        // em qualquer aba antiga/bookmark aberto nela).
        if (this.linhaService.removidas().includes(idInicial)) return;
        if (this.linhaService.linhas().some(l => l.id === idInicial)) return;
        const f = this.rotaLinhaFallback!;
        this.linhaService.adicionarLinha({
          id: f.id,
          nome: f.nome,
          slot: f.slot,
          pagina: f.pagina,
          diaIdx: f.diaIdx,
          cor: f.cor || undefined,
        });
      };
      if (!this.linhaService.removidas().includes(idInicial)
        && !this.linhaService.linhas().some(l => l.id === idInicial)) {
        setTimeout(tentarLocalizar, 2200);
      }
    } else {
      const pagParam = this.route.snapshot.paramMap.get('pagina');
      if (pagParam !== null) {
        const q = this.route.snapshot.queryParamMap;
        const diaRaw = q.get('dia');
        this.linhaService.ativarPorRota(
          Math.max(0, parseInt(pagParam, 10) || 0),
          q.get('slot'),
          diaRaw !== null && diaRaw !== '' ? Number(diaRaw) : null,
          q.get('cor') ?? undefined,
          q.get('linha') ?? undefined,
        );
      }
    }

    // Subscreve mudanças de parâmetro da rota para atualizar idSala
    // quando o usuário clicar em outra linha (componente reutilizado pelo Angular).
    this.paramSub = this.route.paramMap.subscribe((paramMap) => {
      const q = this.route.snapshot.queryParamMap;
      const newId = paramMap.get('id') ?? q.get('linha');
      if (newId === this.idSala()) return;
      this.idSala.set(newId);
      if (!newId) return;
      // Nova sala: garante a linha no catálogo e recalcula tudo para a página
      // dela. Sem isso, o player poderia continuar no episódio/bloco anterior.
      this.linhaService.ativarSala(newId);
      if (!this.linhaService.removidas().includes(newId)
        && !this.linhaService.linhas().some(l => l.id === newId)) {
        this.linhaService.adicionarLinha({
          id: newId,
          nome: 'LINHA',
          slot: q.get('slot'),
          pagina: Math.max(
            0,
            parseInt(q.get('pagina') ?? paramMap.get('pagina') ?? '0', 10) || 0,
          ),
          diaIdx: q.get('dia') !== null && q.get('dia') !== '' ? Number(q.get('dia')) : null,
          cor: q.get('cor') ?? undefined,
        });
      }
      this._lastPagina = -1;
      this._ultimaAssinaturaSala = '';
      if (this.allEpisodiosMap.size > 0) this.computeSlipCascade(this.paginaAlvo());
      this.adWindow.set(null);
      this.adLados = null;
      this.adForce = true;
      this.updateCurrentBloco();
    });
    const seekParam = this.route.snapshot.queryParamMap.get('seek');
    if (seekParam) {
      this.initialSeekOffset = parseInt(seekParam, 10);
    }
    this._timerInterval = setInterval(() => {
      this.currentTime.set(this.nowDate());
      this.updateCurrentBloco();
      this.watchdog();
      this.tickPropaganda();
    }, 1000);

    const linhaInicial = this.linhaDestaSala();
    this._ultimaAssinaturaSala = linhaInicial
      ? `${linhaInicial.slot}|${linhaInicial.pagina}|${linhaInicial.diaIdx}`
      : '';
    this._linhaSub = this.linhaService.mudanca$.subscribe(() => {
      // Numa sala de linha, só importa o catálogo mudar (a linha pode ter sido
      // editada em outra aba). O slot/página/dia GLOBAL não interfere aqui.
      const pag = this.paginaAlvo();
      if (pag !== this._lastPagina) {
        this._lastPagina = pag;
        if (this.allEpisodiosMap.size > 0) this.computeSlipCascade(pag);
        // Propaganda é por página da grade: a janela aberta (e a lista dentro
        // dela) passa a valer para a nova página.
        this.adToken++;
        this.adWindow.set(null);
        this.adLados = null;
        this.adGapTotal = 0;
        this.adForce = true;
        this.tickPropaganda();
      }
      const linha = this.linhaDestaSala();
      const assinaturaSala = linha ? `${linha.slot}|${linha.pagina}|${linha.diaIdx}` : '';
      if (this.idSala() && assinaturaSala === this._ultimaAssinaturaSala) return;
      this._ultimaAssinaturaSala = assinaturaSala;
      this.updateCurrentBloco();
    });

    document.addEventListener('fullscreenchange', this.fsChangeHandler);
    document.addEventListener('webkitfullscreenchange', this.fsChangeHandler);
    document.addEventListener('mozfullscreenchange', this.fsChangeHandler);
    document.addEventListener('keydown', this.keyDownHandler);
    document.addEventListener('keydown', this.menuKeyHandler);
    document.addEventListener('click', this.docClickHandler);
    document.addEventListener('click', this.menuDocClickHandler);
    // Celular: a barra de volume/AO VIVO começa escondida (sem mouse ela
    // ficava presa sobre o vídeo para sempre). Um toque na tela a mostra.
    if (this.coarsePointer) this.dismissed.set(true);
    this.loadBlocos();

    // Avisos de propaganda via polling lento: só ACELERAM a rebusca (adForce);
    // tickPropaganda continua rebuscando sozinho a cada 3s com a janela aberta.
    this.sseSub = this.propagandaService.atualizacoes().subscribe(evt => {
      if (evt.mudou && this.freeGapActive) {
        this.adForce = true;
        this.tickPropaganda();
      }
    });
  }

  ngOnDestroy(): void {
    if (this._timerInterval) clearInterval(this._timerInterval);
    this._linhaSub?.unsubscribe();
    this.paramSub?.unsubscribe();
    this.sseSub?.unsubscribe();
    document.removeEventListener('fullscreenchange', this.fsChangeHandler);
    document.removeEventListener('webkitfullscreenchange', this.fsChangeHandler);
    document.removeEventListener('mozfullscreenchange', this.fsChangeHandler);
    document.removeEventListener('keydown', this.keyDownHandler);
    document.removeEventListener('keydown', this.menuKeyHandler);
    document.removeEventListener('click', this.docClickHandler);
    document.removeEventListener('click', this.menuDocClickHandler);
    window.removeEventListener('resize', this.aoRedimensionar);
    if (this.fsAttemptTimer) clearTimeout(this.fsAttemptTimer);
    if (this.fsIdleTimer) clearTimeout(this.fsIdleTimer);
    if (this.touchIdleTimer) clearTimeout(this.touchIdleTimer);
    if (this.avisoTimer) clearTimeout(this.avisoTimer);
    if (this.copyTimer) clearTimeout(this.copyTimer);
  }

  onScreenPointerMove(event: PointerEvent): void {
    // Dedo não tem hover: o navegador emite pointermove no toque, o que
    // reabria a barra logo depois de ela se esconder.
    if (event.pointerType !== 'mouse') return;
    if (this.isFullscreen()) {
      if (event.clientX === this.lastMouseX && event.clientY === this.lastMouseY) return;
      this.lastMouseX = event.clientX;
      this.lastMouseY = event.clientY;
      this.showFsUi.set(true);
      this.scheduleFsHide();
      return;
    }
    this.dismissed.set(false);
  }

  onScreenClick(event?: Event): void {
    const alvo = event?.target as HTMLElement | null;
    // Clique nos próprios controles (volume, mudo, tela cheia) não mexe no OSD.
    if (alvo?.closest?.('.live-controls, .tile-som, button, input')) return;

    if (this.coarsePointer) {
      // Toque na tela alterna a barra, que se esconde sozinha em 3s.
      if (this.isFullscreen()) {
        const mostrar = !this.showFsUi();
        this.showFsUi.set(mostrar);
        if (mostrar) this.scheduleFsHide();
      } else {
        const mostrar = this.dismissed();
        this.dismissed.set(!mostrar);
        if (mostrar) this.scheduleTouchHide();
      }
      return;
    }

    if (!this.isFullscreen()) this.dismissed.set(false);
  }

  onScreenPointerLeave(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return;
    if (this.isFullscreen()) {
      // Entrar/sair do fullscreen muda o layout e o navegador dispara leave.
      // Não esconde na hora: o timer de ociosidade já faz isso em 2,5s.
      return;
    }
    if (this.fsIdleTimer) clearTimeout(this.fsIdleTimer);
    this.dismissed.set(true);
  }

  private scheduleTouchHide(): void {
    if (this.touchIdleTimer) clearTimeout(this.touchIdleTimer);
    this.touchIdleTimer = setTimeout(() => {
      if (!this.isFullscreen()) this.dismissed.set(true);
    }, 3000);
  }

  private scheduleFsHide(): void {
    if (this.fsIdleTimer) clearTimeout(this.fsIdleTimer);
    this.fsIdleTimer = setTimeout(() => {
      if (this.isFullscreen()) this.showFsUi.set(false);
    }, 2500);
  }

  private loadBlocos(): void {
    this.loading.set(true);
    this.tvService.listBlocos(0, 10000).subscribe({
      next: (res) => {
        this.blocos = res.aBlocos;
        const baseIds = [...new Set(res.aBlocos.filter(b => b.aPrograma).map(b => b.aPrograma!.aId))];
        for(const pid of this.cavaleirosOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        for(const pid of this.dragonBallOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        for(const pid of this.avatarOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        for(const pid of this.bakiOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        for(const pid of this.digimonOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        for(const pid of this.medabotsOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        for(const pid of this.bokuOrder) if(!baseIds.includes(pid)) baseIds.push(pid);
        const programIds = baseIds;

        if (programIds.length === 0) {
          this.loading.set(false);
          return;
        }

        this.diasProgramaMap.clear();
        for (const pid of programIds) {
          const diasQuePassa = [...new Set(
            res.aBlocos
              .filter(b => b.aPrograma?.aId === pid && b.aStatusCode === 'AT' && b.aDiaSemanaDesc)
              .map(b => this.dias.indexOf(b.aDiaSemanaDesc!))
          )].filter(d => d >= 0).sort((a, b) => a - b);
          this.diasProgramaMap.set(pid, diasQuePassa);
        }

        this.tvService.listPrimeirosEpisodiosPorPrograma(programIds, 10000).subscribe({
          next: (rows) => {
            this.allEpisodiosMap.clear();
            limparCacheMultiEp();
            const grouped = new Map<number, EpisodioInfo[]>();
            for (const row of rows) {
              const pid = row.aProgramaId;
              if (!grouped.has(pid)) grouped.set(pid, []);
              grouped.get(pid)!.push({
                aId: row.aId,
                aNumero: row.aNumero,
                aTemporada: row.aTemporada,
                aParte: row.aParte,
                aTitulo: row.aTitulo,
                aDuracao: (row as any).aDuracao ?? null,
                aArquivoId: (row as any).aArquivoId ?? null,
              });
            }
            for (const [pid, eps] of grouped) {
              const isInterleaved = pid===7 || pid===47 || pid===48 || pid===74;
              const parteVal = (e: EpisodioInfo) => (e.aTitulo && e.aTitulo.toLowerCase().includes('parte')) ? 0 : (e.aParte ?? 0);
              const numeroVal = (e: EpisodioInfo) => e.aNumero ?? 9999;
              if(isInterleaved){
                eps.sort((a,b)=> ((a.aTemporada??0)-(b.aTemporada??0)) || (numeroVal(a)-numeroVal(b)) || (parteVal(a)-parteVal(b)));
              } else {
                eps.sort((a,b)=> ((a.aTemporada??0)-(b.aTemporada??0)) || (parteVal(a)-parteVal(b)) || (numeroVal(a)-numeroVal(b)));
              }
              this.allEpisodiosMap.set(pid, eps);
            }

            this.computeSlipCascade(this.paginaAlvo());
            this._lastPagina = this.paginaAlvo();
            this.loading.set(false);
            this.updateCurrentBloco();
          },
          error: () => {
            this.loading.set(false);
          },
        });
      },
      error: () => {
        this.blocos = [];
        this.loading.set(false);
      },
    });
  }

  private updateCurrentBloco(): void {
    // Linha removida da grade: não sintoniza nada (e, principalmente, não
    // ressuscita a linha recriando-a no catálogo).
    if (this.linhaRemovida()) {
      this.currentBloco.set(null);
      this.currentEpisodio.set(null);
      this.videoUrl.set(null);
      this.videoEnded.set(false);
      this.lastDetalheProgramaId = 0;
      this.programaDetalhe.set(null);
      this.loading.set(false);
      return;
    }
    const now = this.currentTime();
    const alvo = this.diaAlvo();
    const dayIdx = alvo.diaIdx;
    const dia = alvo.dia;
    const h = now.getHours();
    const m = now.getMinutes();
    const s = now.getSeconds();
    const currentTime = `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;

    const overrideSlot = this.slotSala();
    let bloco: BlocoOutput | null = null;

    if (overrideSlot) {
      // Em horário pinado, respeita episódios multi-bloco que ocupam o slot
      // (ex.: Re:Zero 00:00 com 50:01 cobre 00:30 — clicar em 00:30 deve
      // continuar o mesmo episódio a partir do minuto 30, não o Parasyte
      // deslocado). Usa a mesma expansão de grade que o modo ao vivo.
      bloco = this.blocoEfetivoAgora(dia, overrideSlot);
      if (!bloco) {
        this.currentBloco.set(null);
        this.currentEpisodio.set(null);
        this.videoUrl.set(null);
        this.videoEnded.set(false);
        this.lastDetalheProgramaId = 0;
        this.programaDetalhe.set(null);
        return;
      }
    }

    if (!bloco) {
      if (overrideSlot) {
        this.currentBloco.set(null);
        this.currentEpisodio.set(null);
        this.videoUrl.set(null);
        this.videoEnded.set(false);
        this.lastDetalheProgramaId = 0;
        this.programaDetalhe.set(null);
        return;
      }
      const matching = this.blocos.filter(b =>
        b.aDiaSemanaDesc === dia && b.aHorario && b.aHorario.substring(0, 5) <= currentTime.substring(0, 5)
      );

      if (matching.length === 0) {
        this.currentBloco.set(null);
        this.currentEpisodio.set(null);
        this.videoUrl.set(null);
        this.videoEnded.set(false);
        this.lastDetalheProgramaId = 0;
        this.programaDetalhe.set(null);
        return;
      }

      matching.sort((a, b) => (b.aHorario ?? '').localeCompare(a.aHorario ?? ''));
      const efetivo = this.blocoEfetivoAgora(dia, currentTime.substring(0, 5));
      if (efetivo) bloco = efetivo;
      else bloco = matching[0];
    }

    const prevSlot = this._lastOverrideSlot;
    this._lastOverrideSlot = overrideSlot ?? null;

    const sameBloco = this.currentBloco()?.aId === bloco.aId && this.currentBloco()?.aHorario === bloco.aHorario;

    // Mudou a página na grade? O episódio-alvo deste bloco muda e o vídeo que
    // está tocando tem que ser trocado. Sem isso, todos os guards abaixo
    // segurariam o episódio antigo até o bloco virar.
    const epAlvo = sameBloco ? this.episodioAlvo(bloco, dia) : null;
    const epMudou = !!epAlvo && this._videoEpId !== null && epAlvo.aId !== this._videoEpId;

    if (sameBloco && this.videoUrl() && prevSlot === overrideSlot && !epMudou) {
      if (this.initialSeekOffset > 0) {
        const video = this.videoRef?.nativeElement;
        if (video) {
          this.seekVideo(this.initialSeekOffset);
          this.liveBase = this.initialSeekOffset;
          this.tuneInAt = Date.now();
          this.initialSeekOffset = 0;
        }
      }
      return;
    }

    this.currentBloco.set(bloco);

    const diaIdxForLive = this.dias.indexOf(dia);
    const displayProg = this.getDisplayProgramaForLive(bloco, diaIdxForLive);
    if (displayProg) {
      this.loadProgramaDetalhe(displayProg.aId);
    } else if (bloco.aPrograma) {
      this.loadProgramaDetalhe(bloco.aPrograma.aId);
    }

    const blocoStart = bloco.aHorario!.substring(0, 5);
    const [bh, bm] = blocoStart.split(':').map(Number);
    const blocoTotalSeconds = bh * 3600 + bm * 60;
    const currentTotalSeconds = h * 3600 + m * 60 + s;
    const epLive = this.episodioAlvo(bloco, dia);
    this.currentEpisodio.set(epLive);
    // Bloco multiepisódio: o tempo livre é 30 min − soma de TODOS os
    // episódios do bloco (não só do que está no ar agora).
    const pacote = this.pacoteDoBloco(bloco, dia);
    const multiEp = pacote.length > 1;
    const somaPacote = multiEp ? duracaoPacote(pacote) : 0;
    const topFree = multiEp ? Math.floor((30 * 60 - somaPacote) / 2) : this.getTopFreeSeconds();

    const ep = this.currentEpisodio();
    const slotIdx = ep ? this.slotIndex() : 0;
    const multiSlotOffset = slotIdx > 0 ? slotIdx * 30 * 60 : 0;
    const elapsedFromFirst = currentTotalSeconds - (blocoTotalSeconds - multiSlotOffset);
    let seekBase: number;
    if (overrideSlot) {
      // A linha criada ANDA com a grade: a posição dela dentro da fileira é a
      // fase do relógio (minutos desde :00/:30), a mesma usada por
      // `fracaoLinhaCriada`. Antes o player pegava o minuto do SLOT — ou zero —
      // e jogava a linha para o começo do bloco. Mantemos a fase do "agora" e
      // só somamos o deslocamento quando o slot da linha é um bloco posterior
      // coberto por um episódio multi-bloco.
      seekBase = this.posicaoLinhaNoBloco(overrideSlot, blocoStart) + multiSlotOffset;
    } else {
      seekBase = elapsedFromFirst;
    }
    const adjustedSeek = seekBase - topFree;
    // No multiepisódio o vídeo do episódio atual começa em 0: o seek é a
    // posição no timeline concatenado menos onde este episódio começou.
    const inicioEp = multiEp ? this.inicioDoEpisodio(pacote, epLive) : 0;
    this.seekSeconds.set(Math.max(0, adjustedSeek - inicioEp));

    if (adjustedSeek < 0) {
      // Com linha criada, `adjustedSeek` JÁ inclui a fase atual do relógio:
      // descontar `desde` adiantaria a entrada no episódio. O desconto só vale
      // para a espera manual sem linha, onde `desde` marca quando ela foi posta.
      const desde = overrideSlot ? 0 : this.desdeSala();
      const elapsed = desde > 0 ? (Date.now() - desde) / 1000 : 0;
      const waitRemaining = Math.max(0, Math.abs(adjustedSeek) - elapsed);
      if (waitRemaining > 0) {
        this.waitSeconds.set(waitRemaining);
        this.videoUrl.set(null);
        this.videoEnded.set(false);
        return;
      }
    }

    const epDuracao = this.currentEpisodio()?.aDuracao;
    // No multiepisódio o "fim" é o fim de TODOS os episódios: entre um e
    // outro o fluxo troca de vídeo (epMudou) em vez de entrar em espera.
    const episodeSec = multiEp ? somaPacote : (epDuracao ? this.parseDurationSec(epDuracao) : 0);
    const bottomFree = multiEp ? Math.ceil((30 * 60 - somaPacote) / 2) : this.getBottomFreeSeconds();
    if (bottomFree > 0 && adjustedSeek >= episodeSec) {
      this.waitSeconds.set(0);
      this.waitingForNext.set(true);
      const video = this.videoRef?.nativeElement;
      if (video && !video.paused) video.pause();
      this.videoUrl.set(null);
      this.videoEnded.set(false);
      return;
    }

    this.waitSeconds.set(0);
    this.waitingForNext.set(false);

    this.isReprise.set(!!bloco.aTipoBlocoDesc?.includes('Rep'));

    if (sameBloco && this.videoUrl() && !epMudou) {
      if (this.videoEnded()) return;
      const video = this.videoRef?.nativeElement;
      if (video) {
        this.seekVideo(this.seekSeconds());
        this.liveBase = this.seekSeconds();
        this.tuneInAt = Date.now();
      }
      return;
    }

    const sameProgram = this.currentBloco()?.aPrograma?.aId === bloco.aPrograma?.aId;
    if (sameProgram && this.videoUrl() && slotIdx > 0 && !epMudou) {
      const video = this.videoRef?.nativeElement;
      if (video) {
        this.seekVideo(this.seekSeconds());
        this.liveBase = this.seekSeconds();
        this.tuneInAt = Date.now();
      }
      return;
    }

    if (bloco.aPrograma) {
      // O vídeo que terminou só bloqueia o MESMO bloco. Quando a grade avança
      // (mesmo que seja outro bloco do mesmo programa) o próximo episódio
      // precisa carregar: sem o `sameBloco` aqui o player ficava preso no
      // "tempo livre" até o usuário dar F5.
      if (sameBloco && this._endedProgramId === bloco.aPrograma.aId && !epMudou) return;
      this.loadVideo(bloco.aPrograma.aId, dia);
    }
  }

  /**
   * Episódio que este bloco deve exibir na página vigente: o da grade
   * (episodioPagina0) com o fallback do índice por dia, igual ao cálculo
   * que alimenta o texto na tela. Em bloco multiepisódio devolve o episódio
   * que está no AR AGORA — o bloco roda vários episódios em sequência.
   */
  private episodioAlvo(bloco: BlocoOutput, dia: string): EpisodioInfo | null {
    const pacote = this.pacoteDoBloco(bloco, dia);
    if (pacote.length > 1) {
      const soma = duracaoPacote(pacote);
      const topFree = Math.floor((30 * 60 - soma) / 2);
      return this.episodioNaPosicao(pacote, this.seekBaseBloco(bloco) - topFree);
    }
    const ep = this.episodioPagina0(bloco, this.dias.indexOf(dia));
    if (ep) return ep;
    const eps = bloco.aPrograma ? this.allEpisodiosMap.get(bloco.aPrograma.aId) : null;
    if (eps && eps.length > 0) return eps[this.getEpisodeIndex(bloco, dia) % eps.length];
    return null;
  }

  /**
   * Bloco multiepisódio: todos os episódios sequenciais que somam menos de
   * 30 min (mesmo cálculo da grade). Fora disso, o bloco tem 1 episódio.
   */
  private pacoteDoBloco(bloco: BlocoOutput, dia: string): EpisodioInfo[] {
    const ep = this.episodioPagina0(bloco, this.dias.indexOf(dia));
    if (!ep) return [];
    if (!this.ehEmpacotavel(bloco)) return [ep];
    const eps = bloco.aPrograma ? this.allEpisodiosMap.get(bloco.aPrograma.aId) : null;
    if (!eps || eps.length === 0) return [ep];
    const idx = eps.indexOf(ep);
    if (idx < 0) return [ep];
    return pacoteBloco(eps, idx);
  }

  /** Sequências flat (Cavaleiros 19:00, DB 18:00...) e fim de semana seguem
   *  um episódio por bloco — o índice deles não avança por consumo. */
  private ehEmpacotavel(bloco: BlocoOutput): boolean {
    if (this.isFimDeSemana(bloco.aDiaSemanaDesc ?? '')) return false;
    return !(this.isBokuWeekend18Horario(bloco) || this.isMedabots1130Horario(bloco)
      || this.isDigimon1230Horario(bloco) || this.isBaki21Horario(bloco)
      || this.isAvatar11Horario(bloco) || this.isCavaleiros19Horario(bloco)
      || this.isDragonBall18Horario(bloco));
  }

  /** Episódio do pacote que cobre a posição `pos` (segundos desde o 1º). */
  private episodioNaPosicao(pacote: EpisodioInfo[], pos: number): EpisodioInfo {
    if (pos < 0) return pacote[0];
    let acc = 0;
    for (const e of pacote) {
      const d = this.parseDurationSec(e.aDuracao ?? null);
      if (d <= 0) return e;
      if (pos < acc + d) return e;
      acc += d;
    }
    return pacote[pacote.length - 1];
  }

  /** Onde o episódio `ep` começa dentro do pacote (segundos desde o 1º). */
  private inicioDoEpisodio(pacote: EpisodioInfo[], ep: EpisodioInfo | null): number {
    if (!ep) return 0;
    let acc = 0;
    for (const e of pacote) {
      if (e.aId === ep.aId) return acc;
      acc += this.parseDurationSec(e.aDuracao ?? null);
    }
    return 0;
  }

  /** Fase da linha dentro de uma fileira de 30 min. Vem da MESMA posição que o
   *  marcador da grade usa, então o vídeo começa no ponto em que a linha está
   *  desenhada (e continua de onde parou ao entrar no próximo bloco). */
  private faseLinhaSegundos(): number {
    const p = this.posicaoDaLinha();
    if (p) return p.faseSeg;
    const now = this.currentTime();
    return (now.getMinutes() % 30) * 60 + now.getSeconds();
  }

  /** Segundos entre o início do bloco e a posição atual da linha criada.
   *  `slotDaLinha` é o horário da linha na grade; quando ele cai num bloco
   *  posterior coberto por um episódio longo, somamos esse deslocamento. */
  private posicaoLinhaNoBloco(slotDaLinha: string, blocoStart: string): number {
    const [oh, om] = slotDaLinha.split(':').map(Number);
    const [bh, bm] = blocoStart.split(':').map(Number);
    const deslocamento = Math.max(0, (oh * 60 + om) - (bh * 60 + bm)) * 60;
    return deslocamento + this.faseLinhaSegundos();
  }

  /** Segundos desde o início do bloco (mesmas fontes do seek), SEM offset de
   *  multibloco: um bloco multiepisódio cabe sempre num único slot de 30 min. */
  private seekBaseBloco(bloco: BlocoOutput): number {
    const now = this.currentTime();
    const blocoStart = (bloco.aHorario ?? '00:00').substring(0, 5);
    const [bh, bm] = blocoStart.split(':').map(Number);
    const blocoTotalSeconds = bh * 3600 + bm * 60;
    const overrideSlot = this.slotSala();
    if (overrideSlot) return this.posicaoLinhaNoBloco(overrideSlot, blocoStart);
    return now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds() - blocoTotalSeconds;
  }

  private loadProgramaDetalhe(programaId: number): void {
    if (programaId === this.lastDetalheProgramaId) return;
    this.lastDetalheProgramaId = programaId;
    const cached = this.programaCache.get(programaId);
    if (cached) {
      this.programaDetalhe.set(cached);
      return;
    }
    this.programaDetalhe.set(null);
    this.programaErro.set(false);
    this.tvService.getPrograma(programaId).subscribe({
      next: (d) => {
        this.programaCache.set(programaId, d);
        if (this.lastDetalheProgramaId === programaId) this.programaDetalhe.set(d);
      },
      error: () => {
        if (this.lastDetalheProgramaId === programaId) {
          this.programaDetalhe.set(null);
          this.programaErro.set(true);
        }
      },
    });
  }

  private loadVideo(programaId: number, dia: string): void {
    const bloco = this.currentBloco();
    if (!bloco) return;
    // episodioAlvo já resolve o bloco multiepisódio (devolve o episódio que
    // está no ar agora) e mantém o fallback do índice por dia.
    const ep = this.episodioAlvo(bloco, dia);
    if (!ep) return;

    this._videoEpId = ep.aId;
    this._endedRecoverCount = 0;
    this._endedRecoverAtPos = 0;
    this.recoverySeek = null;
    this.initialLoadPending = true;
    this.videoStarted = false;
    this.lastProgressPos = -1;
    this.lastProgressAt = 0;
    this.lastBufferedEnd = 0;
    this.videoUrl.set(null);
    this.arquivoAtual = null;
    this.streamOffset = 0;

    // Caminho rápido: a listagem de episódios já traz o arquivo, então o vídeo
    // começa sem esperar a chamada extra de detalhe do episódio (1 RTT a menos
    // entre a troca de bloco e o primeiro frame — pesado no .onion).
    const arquivoId = ep.aArquivoId;
    if (arquivoId) {
      this._suppressAutoPlay = false;
      this._endedProgramId = null;
      this.videoEnded.set(false);
      this.setStreamUrl(arquivoId);
      return;
    }

    this.playerService.getEpisodio(ep.aId).subscribe({
      next: (fullEp) => {
        if (fullEp.aArquivo) {
          this._suppressAutoPlay = false;
          this._endedProgramId = null;
          // Trocou de episódio/página: o novo vídeo tem que tocar mesmo que o
          // anterior tivesse terminado (onVideoLoaded pausa se videoEnded).
          this.videoEnded.set(false);
          this.setStreamUrl(fullEp.aArquivo.aId);
        }
      },
      error: () => {
        setTimeout(() => this.loadVideo(programaId, dia), 3000);
      },
    });
  }

  /**
   * Aponta o <video> para o stream já na posição certa. No HD original o seek
   * usa `#t=` (o navegador aproveita os byte ranges); nas variantes o `inicio`
   * é aplicado pelo ffmpeg no servidor. Sem isso, em rede lenta (.onion/celular)
   * o navegador baixa do byte 0 e só depois busca o "agora", dobrando a cadeia
   * de requisições até o primeiro frame.
   */
  private setStreamUrl(arquivoId: number): void {
    this.arquivoAtual = arquivoId;
    const seek = this.seekSeconds();
    const config = this.playerQuality.config();

    // Nas variantes transcodificadas o seek é feito pelo ffmpeg (`inicio`) e o
    // player recebe uma linha do tempo que começa em 0. Guardamos o corte para
    // converter entre posição absoluta da grade e posição do <video>.
    const usaSeekServidor = config.aAltura != null && config.aBitrate != null && seek > 0;
    this.streamOffset = usaSeekServidor ? Math.floor(seek) : 0;
    if (usaSeekServidor) {
      this.initialLoadPending = false;
      this.recoverySeek = null;
      this.initialSeekOffset = 0;
      this.liveBase = this.streamOffset;
      this.tuneInAt = Date.now();
      this.lastEdgeSyncAt = 0;
    }

    this.videoLoading.set(true);
    this.videoError.set(null);
    const url = this.playerService.streamUrl(arquivoId, seek);
    // No mp4 fragmentado ao vivo o servidor não aceita Range: o nonce garante
    // uma conexão nova mesmo quando o `inicio` recalculado cai no mesmo
    // segundo (senão o Angular não trocaria a src e o vídeo ficaria no erro).
    this.videoUrl.set(this.usaStreamTranscodificado() ? `${url}&_r=${++this._streamNonce}` : url);
  }

  /** Converte posição absoluta da grade para o `currentTime` do stream atual. */
  private seekVideo(absSeconds: number): void {
    const video = this.videoRef?.nativeElement;
    if (!video) return;
    video.currentTime = Math.max(0, Math.floor(absSeconds) - this.streamOffset);
  }

  private episodioPagina0(bloco: BlocoOutput, diaIdx: number, pagina?: number): EpisodioInfo | null {
    const programmaId = bloco.aPrograma?.aId;
    if (!programmaId) return null;
    const eps = this.allEpisodiosMap.get(programmaId);
    if (!eps || eps.length === 0) return null;
    const diaName = this.dias[diaIdx];
    const pag = pagina ?? this.paginaAlvo();

    if (this.isBokuWeekend18Horario(bloco)) {
      const flat = this.getFlatEpisodes(this.bokuOrder);
      if (flat.length===0) return null;
      const wk = this.blocos.filter(b=> b.aStatusCode==='AT' && this.bokuOrder.includes(b.aPrograma?.aId ?? -1) && this.normalizeDia(b.aDiaSemanaDesc??'')===this.normalizeDia(diaName)).sort((a,b)=>(a.aHorario??'').localeCompare(b.aHorario??''));
      const numSlots = wk.length || 4;
      const slotOffset = wk.findIndex(b=>b.aId===bloco.aId);
      if(slotOffset<0) return null;
      return flat[((pag*numSlots+slotOffset)%flat.length+flat.length)%flat.length];
    }
    if (this.isMedabots1130Horario(bloco)) {
      const flat=this.getFlatEpisodes(this.medabotsOrder); if(flat.length===0) return null; const diasQ=this.diasProgramaMap.get(47)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos<0) return null; return flat[((dayPos+pag*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length];
    }
    if (this.isDigimon1230Horario(bloco)) {
      const flat=this.getFlatEpisodes(this.digimonOrder); if(flat.length===0) return null; const diasQ=this.diasProgramaMap.get(22)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos<0) return null; return flat[((dayPos+pag*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length];
    }
    if (this.isBaki21Horario(bloco)) {
      const flat=this.getFlatEpisodes(this.bakiOrder); if(flat.length===0) return null; const diasQ=this.diasProgramaMap.get(9)??this.diasProgramaMap.get(10)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos<0) return null; return flat[((dayPos+pag*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length];
    }
    if (this.isAvatar11Horario(bloco)) {
      const flat=this.getFlatEpisodes(this.avatarOrder); if(flat.length===0) return null; const diasQ=this.diasProgramaMap.get(7)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos<0) return null; return flat[((dayPos+pag*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length];
    }
    if (this.isCavaleiros19Horario(bloco)) {
      const flat=this.getFlatEpisodes(this.cavaleirosOrder); if(flat.length===0) return null; const diasQ=this.diasProgramaMap.get(58)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos<0) return null; return flat[((dayPos+pag*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length];
    }
    if (this.isDragonBall18Horario(bloco)) {
      const flat=this.getFlatEpisodes(this.dragonBallOrder); if(flat.length===0) return null; const diasQ=this.diasProgramaMap.get(30)??[]; const dayPos=diasQ.indexOf(diaIdx); if(dayPos<0) return null; return flat[((dayPos+pag*this.EPISODES_PER_PAGE)%flat.length+flat.length)%flat.length];
    }

    if (this.isFimDeSemana(diaName)) {
      const dayOf = (b: BlocoOutput): number => {
        const d = b.aDiaSemanaDesc ?? '';
        const i = this.dias.indexOf(d);
        return i >= 0 ? i : this.dias.findIndex(x => this.normalizeDia(x) === this.normalizeDia(d));
      };
      const weekendBlocos = this.blocos.filter(b => {
        if (b.aStatusCode !== 'AT' || b.aPrograma?.aId !== programmaId) return false;
        const d = dayOf(b);
        return d === 5 || d === 6;
      }).sort((a, b) => dayOf(a) - dayOf(b) || (a.aHorario ?? '').localeCompare(b.aHorario ?? ''));
      const numSlots = weekendBlocos.length;
      if (numSlots === 0) return null;
      const slotOffset = weekendBlocos.findIndex(b => b.aId === bloco.aId);
      if (slotOffset < 0) return null;
      const pageOffset = pag * numSlots;
      const finalIdx = ((pageOffset + slotOffset) % eps.length + eps.length) % eps.length;
      return eps[finalIdx];
    }

    const diasQ = this.diasProgramaMap.get(programmaId) ?? [];
    const dayPos = diasQ.indexOf(diaIdx);
    if (dayPos < 0) return null;
    // O bloco consome os episódios que exibe (multiepisódio): o índice avança
    // pelo total mostrado nos blocos anteriores — mesma fórmula da grade.
    const base = inicioSlot(`ep-${programmaId}`, eps, pag, dayPos, diasQ.length || this.EPISODES_PER_PAGE);
    const slip = this.contarDeslocamentosAntes(programmaId, pag, diaIdx);
    return eps[(((base - slip) % eps.length) + eps.length) % eps.length];
  }

  private getEpisodeIndex(bloco: BlocoOutput, dia: string): number {
    const programaId = bloco.aPrograma?.aId;
    if (!programaId) return 0;
    const eps = this.allEpisodiosMap.get(programaId);
    if (!eps || eps.length === 0) return 0;
    const ep = this.episodioPagina0(bloco, this.dias.indexOf(dia));
    if (!ep) return 0;
    const idx = eps.indexOf(ep);
    return idx >= 0 ? idx : 0;
  }

  private blocoEfetivoAgora(dia: string, agoraHHMM: string): BlocoOutput | null {
    const diaIdx = this.dias.indexOf(dia);
    const occ = new Map<string, BlocoOutput[]>();
    for (const b of this.blocos) {
      if (b.aStatusCode !== 'AT' || !b.aDiaSemanaDesc || !b.aHorario) continue;
      if (this.normalizeDia(b.aDiaSemanaDesc) !== this.normalizeDia(dia)) continue;
      const t = b.aHorario.substring(0, 5);
      if (!occ.has(t)) occ.set(t, []);
      occ.get(t)!.push(b);
    }
    for (const t of [...occ.keys()].sort((a, b) => a.localeCompare(b))) {
      for (const bloco of [...(occ.get(t) ?? [])]) {
        if (!bloco.aPrograma || bloco.aHorario?.substring(0, 5) !== t) continue;
        const ep = this.episodioPagina0(bloco, diaIdx);
        if (!ep || !ep.aDuracao || this.parseDurationSec(ep.aDuracao) <= 30 * 60) continue;
        const need = Math.ceil(this.parseDurationSec(ep.aDuracao) / (30 * 60));
        for (let s = 1; s < need; s++) {
          const ct = this.addTime(t, s * 30);
          if (ct <= t) continue;
          if (!occ.has(ct)) occ.set(ct, []);
          occ.set(ct, (occ.get(ct) ?? []).filter(x => x.aHorario?.substring(0, 5) !== ct));
          if (!occ.get(ct)!.some(x => x.aId === bloco.aId)) occ.get(ct)!.push(bloco);
        }
      }
    }
    const slot = [...occ.keys()].filter(t => t <= agoraHHMM).sort((a, b) => a.localeCompare(b)).pop();
    if (!slot) return null;
    const list = occ.get(slot) ?? [];
    return list.length > 0 ? list[0] : null;
  }

  private getExpandedSlotsForBloco(bloco: BlocoOutput, diaIdx: number): string[] {
    const slots: string[] = [];
    if (!bloco.aHorario) return slots;
    slots.push(bloco.aHorario.substring(0, 5));
    const ep = this.episodioPagina0(bloco, diaIdx);
    if (!ep || !ep.aDuracao) return slots;
    const sec = this.parseDurationSec(ep.aDuracao);
    if (sec <= 30 * 60) return slots;
    const need = Math.ceil(sec / (30 * 60));
    const t = bloco.aHorario.substring(0, 5);
    for (let s = 1; s < need; s++) {
      slots.push(this.addTime(t, s * 30));
    }
    return slots;
  }

  /** Buffer pronto: esconde o overlay de "sintonizando" sobre o vídeo. */
  onVideoCanPlay(): void {
    this.videoLoading.set(false);
    // A reprodução voltou: some com qualquer mensagem de erro anterior para
    // ela não ficar presa na tela depois de uma recuperação bem-sucedida.
    this.videoError.set(null);
  }

  onVideoLoaded(): void {
    this.videoLoading.set(false);
    this.videoError.set(null);
    const video = this.videoRef?.nativeElement;
    if (!video) return;
    if (this._suppressAutoPlay || this.videoEnded()) {
      video.pause();
      return;
    }
    this.videoEnded.set(false);
    this.suppressSeekGuard = true;

    const offset = this.initialSeekOffset;
    this.initialSeekOffset = 0;
    const recuperando = this.recoverySeek;
    const posicao = recuperando !== null ? recuperando : offset > 0 ? offset : this.seekSeconds();

    // Só reposiciona no primeiro carregamento, numa recuperação de travamento
    // ou num seek explícito: um `loadeddata` tardio reaplicaria o offset de
    // quando o bloco começou e rebobinaria o vídeo do zero.
    if (this.initialLoadPending || recuperando !== null || offset > 0) {
      this.initialLoadPending = false;
      this.recoverySeek = null;
      this.liveBase = posicao;
      this.tuneInAt = Date.now();
      this.lastEdgeSyncAt = 0;
      this.seekVideo(posicao);
    }

    video.muted = this.isMuted();
    video.volume = this.volume();
    const playPromise = video.play();
    if (playPromise) {
      playPromise.catch(() => {
        video.muted = true;
        this.isMuted.set(true);
        video.play().catch(() => {});
      });
    }
    setTimeout(() => (this.suppressSeekGuard = false), 500);
  }

  /** Posição do relógio da grade dentro do arquivo atual (sem limitar pelo
   *  buffer): é a borda que o vídeo deveria alcançar neste instante. */
  private bordaRelogio(): number {
    const elapsed = this.tuneInAt ? Math.max(0, (Date.now() - this.tuneInAt) / 1000) : 0;
    return Math.max(0, this.liveBase + elapsed);
  }

  /** Posição que o vídeo deveria ocupar pelo relógio da grade. */
  private wallEdge(): number {
    const video = this.videoRef?.nativeElement;
    let edge = this.bordaRelogio();
    if (video && isFinite(video.duration) && video.duration > 0) {
      // Com `inicio` o duration é o tempo RESTANTE; a borda continua absoluta.
      edge = Math.min(edge, this.streamOffset + video.duration);
    }
    return Math.max(0, edge);
  }

  /** Fim do trecho que o navegador já baixou (ou a própria posição, se vazio). */
  private bufferedEnd(video: HTMLVideoElement): number {
    try {
      const b = video.buffered;
      for (let i = 0; i < b.length; i++) {
        if (video.currentTime >= b.start(i) - 1 && video.currentTime <= b.end(i)) return b.end(i);
      }
      if (b.length > 0) return b.end(b.length - 1);
    } catch {}
    return video.currentTime;
  }

  /**
   * Aproxima o vídeo da borda da grade SEM sair do que já foi baixado. Saltar
   * para um ponto sem dados (ou saltar de novo a cada `playing`) prendia o
   * elemento numa busca que nunca terminava — era o travamento na tela.
   */
  private syncToEdge(): void {
    const video = this.videoRef?.nativeElement;
    if (!video || !this.tuneInAt || this.suppressSeekGuard) return;
    const wall = this.wallEdge();
    const posicao = this.streamOffset + video.currentTime;
    const atraso = wall - posicao;
    if (atraso <= 3) return;
    const alvo = Math.min(wall, this.streamOffset + this.bufferedEnd(video) - 0.5);
    if (alvo - posicao <= 2) return;
    const agora = Date.now();
    if (agora - this.lastEdgeSyncAt < 3000) return;
    this.lastEdgeSyncAt = agora;
    this.suppressSeekGuard = true;
    try {
      this.seekVideo(alvo);
    } catch {}
    setTimeout(() => (this.suppressSeekGuard = false), 400);
  }

  onSeeking(): void {
    this.syncToEdge();
  }

  onPlayState(playing: boolean): void {
    this.isPlaying.set(playing);
    if (playing) this.syncToEdge();
  }

  /** O player está usando a variante transcodificada (mp4 fragmentado ao vivo)? */
  private usaStreamTranscodificado(): boolean {
    const config = this.playerQuality.config();
    return config.aAltura != null && config.aBitrate != null;
  }

  onVideoError(): void {
    if (!this.videoUrl() || this.videoEnded()) return;
    const code = this.videoRef?.nativeElement?.error?.code;
    const textos: Record<number, string> = {
      2: 'falha de rede ao baixar o vídeo',
      4: 'formato de vídeo não suportado',
    };

    // Códigos 1 (abortado) e 3 (decodificação) são, na prática, transitórios
    // num stream ao vivo: troca de fragmento, seek ou recarga do ffmpeg. Em
    // vez de assustar com "o aparelho não conseguiu decodificar o vídeo" a
    // cada oscilação, mostramos o overlay de carregamento e deixamos o
    // watchdog/recoverPlayback reabrir o sinal na borda atual.
    if (code === 1 || code === 3) {
      this.videoError.set(null);
      this.videoLoading.set(true);
      this.recoverPlayback();
      return;
    }

    this.videoError.set(textos[code ?? 0] ?? 'erro ao carregar o vídeo');
    this.recoverPlayback();
  }

  /**
   * Roda a cada segundo: se o vídeo parar de avançar (rede caiu, busca que não
   * termina, elemento pausado sozinho), tenta retomar e, na falta de progresso,
   * recarrega o arquivo a partir da borda da grade.
   */
  private watchdog(): void {
    if (!this.videoUrl()) {
      this.lastProgressPos = -1;
      this.lastProgressAt = 0;
      this.lastBufferedEnd = 0;
      this.recoverAttempts = 0;
      this.videoStarted = false;
      return;
    }
    if (this.videoEnded() || this.freeGapActive) return;
    const video = this.videoRef?.nativeElement;
    if (!video) return;
    // Aba ociosa: o navegador pode suspender a reprodução e não é travamento.
    if (document.hidden) {
      this.lastProgressPos = -1;
      this.lastProgressAt = 0;
      return;
    }

    const agora = Date.now();
    // Dados chegando (buffer crescendo) é progresso, mesmo com o relógio do
    // vídeo parado: em rede lenta o primeiro frame demora e o recarregamento
    // automático no meio da busca mataria a reprodução (tela preta pra sempre).
    const bEnd = this.bufferedEnd(video);
    if (bEnd > this.lastBufferedEnd + 0.25) {
      this.lastBufferedEnd = bEnd;
      this.lastProgressAt = agora;
    }
    const pos = video.currentTime;
    if (pos !== this.lastProgressPos) {
      this.lastProgressPos = pos;
      this.lastProgressAt = agora;
      if (pos > 0) this.videoStarted = true;
      if (agora > this.nextRecoverAt) this.recoverAttempts = 0;
    } else if (!this.lastProgressAt) {
      this.lastProgressAt = agora;
    } else if (agora - this.lastProgressAt >= (this.videoStarted ? 8000 : 45000)) {
      this.recoverPlayback();
      return;
    }

    if (video.paused) {
      if (this.videoStarted) video.play().catch(() => {});
      return;
    }
    this.syncToEdge();
  }

  private recoverPlayback(): void {
    const video = this.videoRef?.nativeElement;
    if (!video) return;
    const agora = Date.now();
    if (agora < this.nextRecoverAt) return;

    if (this.recoverAttempts >= 3) {
      this.recoverAttempts = 0;
      this.nextRecoverAt = agora + 30000;
    } else {
      this.recoverAttempts++;
      this.nextRecoverAt = agora + 5000;
    }

    this.lastProgressAt = agora;
    this.lastProgressPos = -1;
    this.lastBufferedEnd = 0;

    // Variante transcodificada: é um mp4 fragmentado ao vivo, sem suporte a
    // Range/seek. Recarregar a MESMA URL (com o `inicio` de quando sintonizou)
    // e depois buscar a borda atual pedia um ponto fora do buffer — o Chrome
    // respondia com MEDIA_ERR_DECODE em laço. Aqui reabrimos o stream com um
    // `inicio` novo na borda atual: o ffmpeg recomeça do "agora" (timeline 0) e
    // o player continua de onde a grade está, sem seek no elemento.
    if (this.arquivoAtual != null && this.usaStreamTranscodificado()) {
      this.seekSeconds.set(Math.max(0, Math.floor(this.wallEdge())));
      this.recoverySeek = null;
      this.initialLoadPending = false;
      this.initialSeekOffset = 0;
      this.videoError.set(null);
      this.videoLoading.set(true);
      this.setStreamUrl(this.arquivoAtual);
      return;
    }

    // HD original: os byte ranges deixam buscar; recarrega o mesmo arquivo
    // apontando para a borda da grade (reaplicar o offset do bloco rebobinaria
    // o vídeo para o começo dele).
    this.recoverySeek = this.wallEdge();
    try {
      video.load();
    } catch {}
  }

  onPauseBlocked(): void {
    // Pausa intencional (fim do conteúdo, espera do próximo bloco): não luta.
    if (this.videoEnded() || this._suppressAutoPlay || this.freeGapActive) return;
    this.isPlaying.set(true);
    const video = this.videoRef?.nativeElement;
    if (video && video.paused) {
      video.play().catch(() => {});
    }
  }

  onVideoEnded(): void {
    if (this.retomarConteudoSeAntecipado()) return;
    this.videoEnded.set(true);
    this.isPlaying.set(false);
    this._suppressAutoPlay = true;
    this._endedProgramId = this.currentBloco()?.aPrograma?.aId ?? null;
    const video = this.videoRef?.nativeElement;
    if (video) {
      video.pause();
    }
  }

  /**
   * O stream de baixa qualidade é um MP4 fragmentado sem duração no cabeçalho.
   * O Chrome pode considerar o vídeo encerrado no fim do trecho já bufferizado,
   * antes do fim real do episódio, e cair no "Tempo livre" no meio do bloco.
   * Enquanto o relógio da grade ainda estiver dentro do episódio, reabre o
   * stream na borda atual em vez de aceitar esse fim prematuro.
   */
  private retomarConteudoSeAntecipado(): boolean {
    if (this.arquivoAtual == null) return false;
    const bloco = this.currentBloco();
    const ep = this.currentEpisodio();
    if (!bloco || !ep) return false;

    // Bloco multiepisódio: se o relógio já entrou no próximo episódio do
    // pacote, deixa o fluxo normal trocar o arquivo (não reabre o que acabou).
    const alvo = this.episodioAlvo(bloco, this.diaAlvo().dia);
    if (alvo && this._videoEpId !== null && alvo.aId !== this._videoEpId) {
      this._suppressAutoPlay = false;
      this.videoEnded.set(false);
      this.updateCurrentBloco();
      return true;
    }

    const duracao = this.parseDurationSec(ep.aDuracao ?? null);
    if (duracao <= 0) return false;

    const borda = this.bordaRelogio();
    // Fim legítimo: o relógio já alcançou a duração do episódio.
    if (borda >= duracao - 2) return false;

    // Se o vídeo andou desde a última reposição, o problema não é um laço:
    // zera o contador para permitir novas recuperações ao longo do episódio.
    if (borda - this._endedRecoverAtPos > 20) this._endedRecoverCount = 0;
    // Arquivo menor que a duração cadastrada: depois de algumas tentativas
    // não há mais conteúdo para buscar; aceita o fim para não recarregar em laço.
    if (this._endedRecoverCount >= 4) return false;

    const alvoPos = Math.max(1, Math.min(Math.floor(borda), Math.floor(duracao) - 1));
    this._endedRecoverCount++;
    this._endedRecoverAtPos = alvoPos;
    this.seekSeconds.set(alvoPos);
    this._suppressAutoPlay = false;
    this.videoEnded.set(false);
    this.setStreamUrl(this.arquivoAtual);
    // No HD o seek é por `#t=` e o `loadeddata` não reaplica o offset; fixa a
    // borda já na posição da reposição para o relógio não voltar ao início.
    this.liveBase = alvoPos;
    this.tuneInAt = Date.now();
    this.lastEdgeSyncAt = 0;
    this.lastProgressAt = Date.now();
    this.lastProgressPos = -1;
    this.lastBufferedEnd = 0;
    return true;
  }

  get freeCountdownSec(): number {
    const now = this.currentTime();
    const intoSlot = (now.getMinutes() % 30) * 60 + now.getSeconds();
    return Math.max(0, 30 * 60 - intoSlot);
  }

  // ---- Janela de propaganda no slate de intervalo ----
  private readonly propagandaService = inject(PropagandaService);
  readonly adWindow = signal<AdWindow | null>(null);
  private adPending = false;
  /** Invalida respostas de fetch quando o slate se fecha. */
  private adToken = 0;
  /** Periodicidade da rebusca da lista enquanto o slate está aberto, em ms. */
  private readonly adRefreshMs = 3000;
  private adLastFetchAt = 0;
  /** Um aviso do SSE pediu rebusca imediata. */
  private adForce = false;
  private sseSub?: Subscription;
  /** Lados e total do gap congelados na abertura do slate. */
  private adLados: { blocoId: number; posicao: PropagandaPosicaoCode }[] | null = null;
  private adGapTotal = 0;

  /**
   * Um único slate para o intervalo: cobre do fim do conteúdo do bloco atual
   * até o início do conteúdo do próximo, somando os dois tempos livres.
   */
  get freeGapActive(): boolean {
    return this.waitSeconds() > 0 || this.waitingForNext() || (this.videoEnded() && !!this.videoUrl());
  }

  /** Segundos restantes do slate único (fim deste bloco + início do próximo). */
  get freeGapSec(): number {
    if (this.waitSeconds() > 0) return this.waitSeconds();
    const prox = this.nextBloco;
    return prox ? this.freeCountdownSec + this.topFreeDoBloco(prox) : this.freeCountdownSec;
  }

  /** Tempo livre no topo de um bloco: metade do que sobra do slot. */
  private topFreeDoBloco(bloco: BlocoOutput): number {
    const pacote = this.pacoteDoBloco(bloco, bloco.aDiaSemanaDesc ?? this.diaAlvo().dia);
    if (pacote.length === 0) return 0;
    const soma =
      pacote.length > 1 ? duracaoPacote(pacote) : this.parseDurationSec(pacote[0].aDuracao ?? null);
    if (soma <= 0) return 0;
    const slots = Math.max(1, Math.ceil(soma / (30 * 60)));
    return Math.floor(Math.max(0, slots * 30 * 60 - soma) / 2);
  }

  /**
   * Abre/atualiza/fecha a janela de propaganda do slate: ao entrar no intervalo
   * congela lados (BA do bloco atual + TO do próximo; na espera antes do
   * conteúdo, BA da linha anterior + TO do atual) e a duração total, e busca
   * as propagandas — rebuscando a cada `adRefreshMs` enquanto o slate está
   * aberto (o SSE só acelera), para o que a grade cadastrar ou remover em
   * tempo de intervalo valer na hora.
   */
  private tickPropaganda(): void {
    if (!this.freeGapActive) {
      if (this.adWindow() || this.adPending) this.adToken++;
      this.adWindow.set(null);
      this.adPending = false;
      this.adForce = false;
      this.adLados = null;
      this.adGapTotal = 0;
      this.adLastFetchAt = 0;
      return;
    }
    if (this.adPending) return;

    if (!this.adLados) {
      const lados = this.calcularLadosGap();
      if (!lados) return; // sem bloco definido ainda: tenta no próximo tick
      this.adLados = lados;
      this.adGapTotal = this.freeGapSec;
    }

    const agora = Date.now();
    if (this.adWindow() && !this.adForce) {
      // O SSE acelera via adForce; sem depender dele, a lista rebusca a cada
      // adRefreshMs — evento perdido (conexão zumbi, aba suspensa) não deixa
      // a janela presa na lista antiga até o fim do intervalo.
      if (agora - this.adLastFetchAt < this.adRefreshMs) return;
    }
    this.adForce = false;
    this.adLastFetchAt = agora;

    const token = ++this.adToken;
    this.adPending = true;
    forkJoin(this.adLados.map(l => this.propagandaService.list(l.blocoId, l.posicao, this.paginaAlvo()))).subscribe({
      next: respostas => {
        this.adPending = false;
        if (token !== this.adToken || !this.freeGapActive) return;
        // Os lados vêm na ordem do gap (de cima, depois de baixo): ordena só
        // dentro de cada lado, senão as filas se misturam.
        const itens = respostas
          .flatMap(r => [...(r.aPropagandas ?? [])].sort((a, b) => (a.aOrdem ?? 0) - (b.aOrdem ?? 0)))
          .filter(p => (p.aDuracaoSeg ?? 0) > 0);
        const soma = itens.reduce((total, p) => total + (p.aDuracaoSeg ?? 0), 0);
        const meio = this.adGapTotal / 2;
        this.adWindow.set({
          gapTotal: this.adGapTotal,
          winStart: Math.max(0, meio - soma / 2),
          winEnd: Math.min(this.adGapTotal, meio + soma / 2),
          itens,
        });
      },
      error: () => {
        this.adPending = false;
        if (token !== this.adToken || !this.freeGapActive) return;
        // Mantém a última lista boa; sem nada ainda, o slate fica "Tempo livre".
        if (!this.adWindow()) {
          this.adWindow.set({ gapTotal: this.adGapTotal, winStart: 0, winEnd: 0, itens: [] });
        }
      },
    });
  }

  /** Lados do gap a consultar, ou null quando o bloco corrente ainda não existe. */
  private calcularLadosGap(): { blocoId: number; posicao: PropagandaPosicaoCode }[] | null {
    const atual = this.currentBloco();
    if (!atual) return null;
    if (this.waitSeconds() > 0) {
      // Espera no topo do slot: o slate é a CAUDA do intervalo anterior e a
      // grade grava o card de soma em [BA da linha anterior, TO desta] — a
      // peça nova entra no lado de cima, então só o TO deixaria a rebusca vazia.
      const lados: { blocoId: number; posicao: PropagandaPosicaoCode }[] = [];
      const anterior = this.blocoLinhaAnterior(atual);
      if (anterior && anterior.aId !== atual.aId) lados.push({ blocoId: anterior.aId, posicao: 'BA' });
      lados.push({ blocoId: atual.aId, posicao: 'TO' });
      return lados;
    }
    const lados: { blocoId: number; posicao: PropagandaPosicaoCode }[] = [
      { blocoId: atual.aId, posicao: 'BA' },
    ];
    const prox = this.nextBloco;
    if (prox && prox.aId !== atual.aId) lados.push({ blocoId: prox.aId, posicao: 'TO' });
    return lados;
  }

  /** Bloco da linha (horário) imediatamente anterior ao do bloco dado — o
   *  mesmo par do card de soma da grade. A grade é de 30 em 30 min com uma
   *  célula por (dia, horário): a linha anterior é a anterior no conjunto
   *  global de horários; sem bloco ATivo nela no dia, o card da grade também
   *  não existe e o quadrado individual grava só no TO do atual. */
  private blocoLinhaAnterior(atual: BlocoOutput): BlocoOutput | null {
    const dia = atual.aDiaSemanaDesc;
    const h = atual.aHorario?.substring(0, 5);
    if (!dia || !h) return null;
    let prev = '';
    for (const b of this.blocos) {
      const t = b.aHorario?.substring(0, 5);
      if (t && t < h && t > prev) prev = t;
    }
    if (!prev) return null;
    const gradeId = atual.aGrade?.aId;
    const daLinha = this.blocos.filter(b =>
      b.aStatusCode === 'AT' &&
      b.aDiaSemanaDesc &&
      this.normalizeDia(b.aDiaSemanaDesc) === this.normalizeDia(dia) &&
      b.aHorario?.substring(0, 5) === prev &&
      (!gradeId || b.aGrade?.aId === gradeId));
    return daLinha.length ? daLinha[daLinha.length - 1] : null;
  }

  private adElapsed(): number {
    const w = this.adWindow();
    if (!w) return -1;
    return Math.max(0, w.gapTotal - this.freeGapSec);
  }

  /** Slate mostrando "Propaganda" (dentro da janela central do intervalo). */
  get propagandaActive(): boolean {
    const w = this.adWindow();
    if (!w || w.itens.length === 0) return false;
    const decorrido = this.adElapsed();
    return decorrido >= w.winStart && decorrido < w.winEnd;
  }

  /** Segundos restantes da janela de propaganda. */
  get propagandaSec(): number {
    const w = this.adWindow();
    if (!w) return 0;
    return Math.max(0, Math.ceil(w.winEnd - this.adElapsed()));
  }

  get propagandaAtual(): PropagandaOutput | null {
    const w = this.adWindow();
    if (!w || !this.propagandaActive) return null;
    const naJanela = this.adElapsed() - w.winStart;
    let acumulado = 0;
    for (const p of w.itens) {
      acumulado += p.aDuracaoSeg ?? 0;
      if (naJanela < acumulado) return p;
    }
    return w.itens[w.itens.length - 1] ?? null;
  }

  get propagandaLabel(): string {
    const w = this.adWindow();
    const atual = this.propagandaAtual;
    if (!w || !atual) return '';
    return `${w.itens.indexOf(atual) + 1} de ${w.itens.length}`;
  }

  /**
   * Contagem do "Tempo livre": (total do gap − soma das propagandas) / 2 antes
   * da janela e o mesmo tanto depois dela. A caixa conta até a PRÓXIMA troca
   * (propaganda ou conteúdo), não o intervalo inteiro.
   */
  get tempoLivreSec(): number {
    const w = this.adWindow();
    if (!w || w.itens.length === 0) return this.freeGapSec;
    const decorrido = this.adElapsed();
    if (decorrido < w.winStart) return Math.max(0, Math.ceil(w.winStart - decorrido));
    if (decorrido < w.winEnd) return this.propagandaSec;
    return Math.max(0, Math.ceil(w.gapTotal - decorrido));
  }

  togglePlay(): void {
    const video = this.videoRef?.nativeElement;
    if (!video || video.ended) return;
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  toggleMute(): void {
    const video = this.videoRef?.nativeElement;
    const muted = !this.isMuted();
    this.isMuted.set(muted);
    if (video) video.muted = muted;
  }

  /** Botão 🔊 do tile do mosaico: alterna o mudo sem acionar a navegação do
   * tile (o clique na tela abre a sala do player) e avisa o mosaico. */
  alternarSomTile(ev: Event): void {
    ev.stopPropagation();
    ev.preventDefault();
    this.toggleMute();
    this.somTileLigado.emit(!this.isMuted());
  }

  /** Força o estado do mudo de fora — o mosaico usa para garantir que só um
   * tile fale por vez (ao ligar o som de um tile, os outros calam). */
  definirMudo(mudo: boolean): void {
    this.isMuted.set(mudo);
    const video = this.videoRef?.nativeElement;
    if (video) {
      video.muted = mudo;
      if (!mudo && video.paused && !video.ended) {
        video.play().catch(() => { /* sem gesto: fica mudo até o próximo toque */ });
      }
    }
  }

  onVolumeInput(event: Event): void {
    const value = parseFloat((event.target as HTMLInputElement).value);
    this.volume.set(value);
    const video = this.videoRef?.nativeElement;
    if (video) {
      video.volume = value;
      if (value > 0 && this.isMuted()) {
        this.isMuted.set(false);
        video.muted = false;
      }
    }
  }

  /** Seletor dos controles: altera a qualidade de todos os espectadores. */
  alterarQualidade(event: Event): void {
    const codigo = (event.target as HTMLSelectElement | null)?.value;
    if (codigo) this.playerQuality.alterar(codigo);
  }

  toggleMenuUsuario(): void {
    this.menuUsuarioAberto.update(v => !v);
  }

  abrirAuthMenu(modo: AuthModalMode): void {
    this.menuUsuarioAberto.set(false);
    void this.authModal.abrir(modo);
  }

  irParaMenu(url: string): void {
    this.menuUsuarioAberto.set(false);
    void this.router.navigateByUrl(url);
  }

  sairMenu(): void {
    this.menuUsuarioAberto.set(false);
    this.auth.logout();
  }

  toggleFullscreen(): void {
    const el = this.wrapRef?.nativeElement;
    if (!el) return;

    // Cada clique invalida o clique anterior (evita promise tardia reabrir).
    const tentativa = ++this.fsTentativa;

    if (this.fsFallbackAtivo) {
      this.sairFullscreenFallback();
      return;
    }

    const doc = document as Document & {
      exitFullscreen?: () => Promise<void>;
      webkitExitFullscreen?: () => Promise<void>;
      mozCancelFullScreen?: () => Promise<void>;
    };
    const alvo = el as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void>;
      mozRequestFullScreen?: () => Promise<void>;
    };

    if (this.fullscreenElement) {
      const sair = doc.exitFullscreen
        ?? doc.webkitExitFullscreen
        ?? doc.mozCancelFullScreen;
      if (sair) {
        Promise.resolve(sair.call(document)).catch(() => {
          if (tentativa === this.fsTentativa) this.entrarFullscreenFallback();
        });
      }
      return;
    }

    const entrar = alvo.requestFullscreen
      ?? alvo.webkitRequestFullscreen
      ?? alvo.mozRequestFullScreen;

    if (!entrar) {
      this.entrarFullscreenFallback();
      return;
    }

    Promise.resolve(entrar.call(alvo)).then(() => {
      // Electron/browsers embutidos podem resolver a promise sem entrar no
      // fullscreen de verdade. Nesse caso usamos o fallback CSS.
      if (tentativa === this.fsTentativa && !this.fullscreenElement && !this.fsFallbackAtivo) {
        this.entrarFullscreenFallback();
      }
    }).catch(() => {
      if (tentativa !== this.fsTentativa) return;
      // Alguns navegadores móveis só aceitam fullscreen no próprio <video>.
      const video = this.videoRef?.nativeElement as (HTMLVideoElement & {
        webkitEnterFullscreen?: () => void;
      }) | undefined;
      try { video?.webkitEnterFullscreen?.call(video); } catch { /* sem fullscreen */ }
      if (!this.fullscreenElement && !this.fsFallbackAtivo) this.entrarFullscreenFallback();
    });

    // Nesses ambientes a promise nem resolve nem rejeita — timeout decide.
    if (this.fsAttemptTimer) clearTimeout(this.fsAttemptTimer);
    this.fsAttemptTimer = setTimeout(() => {
      if (tentativa === this.fsTentativa && !this.fullscreenElement && !this.fsFallbackAtivo) {
        this.entrarFullscreenFallback();
      }
    }, 400);
  }

  private entrarFullscreenFallback(): void {
    const el = this.wrapRef?.nativeElement;
    if (!el || this.fsFallbackAtivo) return;
    if (this.fsAttemptTimer) clearTimeout(this.fsAttemptTimer);
    this.fsFallbackAtivo = true;
    el.classList.add('tv-fullscreen-fallback');
    document.body.classList.add('tv-fullscreen-fallback-body');
    this.isFullscreen.set(true);
    this.showFsUi.set(true);
    this.scheduleFsHide();
  }

  private removerClasseFallback(): void {
    const el = this.wrapRef?.nativeElement;
    el?.classList.remove('tv-fullscreen-fallback');
    document.body.classList.remove('tv-fullscreen-fallback-body');
    this.fsFallbackAtivo = false;
    if (this.fsAttemptTimer) clearTimeout(this.fsAttemptTimer);
  }

  private sairFullscreenFallback(): void {
    if (!this.fsFallbackAtivo) return;
    this.removerClasseFallback();
    if (this.fullscreenElement) return; // o nativo assumiu a tela
    this.isFullscreen.set(false);
    this.showFsUi.set(true);
    this.dismissed.set(false);
    if (this.fsIdleTimer) clearTimeout(this.fsIdleTimer);
  }

  get liveElapsed(): number {
    const bloco = this.currentBloco();
    if (!bloco?.aHorario) return 0;
    const now = this.currentTime();
    const [bh, bm] = bloco.aHorario.substring(0, 5).split(':').map(Number);
    return Math.max(0, now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds() - (bh * 3600 + bm * 60));
  }

  get nowTimeFormatted(): string {
    const now = this.currentTime();
    return now.getHours().toString().padStart(2, '0') + ':' + now.getMinutes().toString().padStart(2, '0') + ':' + now.getSeconds().toString().padStart(2, '0');
  }

  get currentGradeName(): string {
    return this.currentBloco()?.aGrade?.aNome ?? '';
  }

  get liveDisplayPrograma(): { aId: number; aNome: string } | null {
    const bloco = this.currentBloco();
    if (!bloco) return null;
    return this.getDisplayProgramaForLive(bloco, this.effectiveDayIdx());
  }
  get liveDisplayNome(): string {
    return this.liveDisplayPrograma?.aNome ?? this.currentBloco()?.aPrograma?.aNome ?? '';
  }
  get capaUrl(): string | null {
    const displayId = this.liveDisplayPrograma?.aId ?? this.programaDetalhe()?.aId;
    if (displayId) return this.tvService.getProgramaCapaUrl(displayId);
    if (this.programaDetalhe()?.aId) return this.tvService.getProgramaCapaUrl(this.programaDetalhe()!.aId);
    return this.tvService.getProgramaCapaUrl(this.currentBloco()?.aPrograma?.aId);
  }

  get channelNumber(): string {
    const bloco = this.currentBloco();
    if (!bloco?.aHorario) return '--';
    const dia = this.diaAlvo().dia;
    const list = this.blocos
      .filter(b => b.aDiaSemanaDesc === dia && b.aHorario)
      .sort((a, b) => (a.aHorario ?? '').localeCompare(b.aHorario ?? ''));
    const idx = list.findIndex(b => b.aId === bloco.aId);
    return (idx >= 0 ? idx + 1 : 1).toString().padStart(2, '0');
  }

  get currentFaixa(): string {
    const h = this.currentTime().getHours();
    if (h < 6) return 'Madrugada';
    if (h < 12) return 'Manhã';
    if (h < 18) return 'Tarde';
    if (h < 22) return 'Noite';
    return 'Prime Time';
  }

  classificacaoBadgeClass(desc: string | null | undefined): string {
    if (!desc) return 'bg-gray-600 text-white';
    if (desc.includes('18') || desc.includes('MA')) return 'bg-black text-white border border-red-600';
    if (desc.includes('16')) return 'bg-red-600 text-white';
    if (desc.includes('14')) return 'bg-orange-500 text-white';
    if (desc.includes('12')) return 'bg-yellow-400 text-black';
    if (desc.includes('10') || desc.includes('Y7')) return 'bg-blue-500 text-white';
    return 'bg-green-600 text-white';
  }

  formatTime(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }

  get upcomingBlocos(): BlocoOutput[] {
    const limite = this.listCapacity();
    const alvo = this.diaAlvo();
    const dayIdx = alvo.diaIdx;
    const relogio = this.nowTimeFormatted.substring(0, 5);
    const currentTime = this.slotSala() ?? relogio;
    const gradeId = this.currentBloco()?.aGrade?.aId;

    // Percorre os dias em ordem cronológica (hoje → amanhã → …), sempre de
    // dentro do dia para fora. Assim 20:30, 21:00 … 23:30 vêm antes de 00:00
    // do dia seguinte — um sort() por string os jogaria para o fim e o slice
    // os descartaria, mostrando 00:00…05:00 no lugar do restante de hoje.
    const result: BlocoOutput[] = [];
    for (let offset = 0; offset < 7 && result.length < limite; offset++) {
      const dia = this.dias[(dayIdx + offset) % 7];
      const doDia = this.blocos
        .filter(b =>
          b.aDiaSemanaDesc === dia &&
          b.aHorario &&
          (offset > 0 || b.aHorario.substring(0, 5) >= currentTime) &&
          (!gradeId || b.aGrade?.aId === gradeId)
        )
        .sort((a, b) => (a.aHorario ?? '').localeCompare(b.aHorario ?? ''));
      for (const b of doDia) {
        if (result.length >= limite) break;
        result.push(b);
      }
    }
    return result;
  }

  get nextBloco(): BlocoOutput | null {
    const cur = this.currentBloco();
    if (!cur) return null;

    const curHorario = cur.aHorario?.substring(0, 5);
    if (!curHorario) return null;

    const dia = cur.aDiaSemanaDesc;
    if (!dia) return null;
    const diaIdx = this.dias.indexOf(dia);
    const ep = this.episodioPagina0(cur, diaIdx);

    let endHorario = curHorario;
    if (ep && ep.aDuracao) {
      const epSec = this.parseDurationSec(ep.aDuracao);
      const slotsNeeded = Math.ceil(epSec / (30 * 60));
      endHorario = this.addTime(curHorario, slotsNeeded * 30);
    }

    const gradeId = cur.aGrade?.aId;

    const candidates = this.blocos.filter(b =>
      b.aDiaSemanaDesc === dia &&
      b.aHorario &&
      b.aHorario.substring(0, 5) >= endHorario &&
      (!gradeId || b.aGrade?.aId === gradeId)
    );

    return candidates.sort((a, b) => (a.aHorario ?? '').localeCompare(b.aHorario ?? ''))[0] ?? null;
  }

  /** Programa/episódio que entra no ar depois do bloco atual (card "A seguir"). */
  get proximoEpisodio(): { bloco: BlocoOutput; episodio: EpisodioInfo | null } | null {
    const bloco = this.nextBloco;
    if (!bloco) return null;
    return { bloco, episodio: this.episodioAlvo(bloco, bloco.aDiaSemanaDesc ?? '') };
  }
}
