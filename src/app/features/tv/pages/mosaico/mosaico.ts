import { Component, computed, inject, OnInit, OnDestroy, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TvService, BlocoOutput, GradeOutput } from '../../services/tv.service';
import { AuthService } from '../../../../core/services/auth.service';
import { ServerTimeService } from '../../../../core/services/server-time.service';
import { PlayerAoVivo } from '../player-ao-vivo/player-ao-vivo';

/** Tile de "próximo": o bloco da grade e o arquivo do preview (360p mudo). */
interface TileProximo {
  bloco: BlocoOutput;
  arquivoId: number | null;
}

/**
 * Mosaico / multiview (/tv/mosaico).
 *
 * <p>1 tile com o ao vivo na borda real (o próprio player em modo tile, sem
 * chrome) + N tiles com os próximos programas da grade, cada um com um clipe
 * mudo em 360p. Layout alternável 2×2 / 3×3, a escolha fica no navegador.
 * Clique no ao vivo abre a sala do player; clique num próximo abre a grade.</p>
 */
@Component({
  selector: 'app-mosaico',
  imports: [RouterLink, PlayerAoVivo],
  templateUrl: './mosaico.html',
  styleUrl: './mosaico.css',
})
export class Mosaico implements OnInit, OnDestroy {

  readonly tvService = inject(TvService);
  private readonly serverTime = inject(ServerTimeService);
  /** A grade é de admin: os links pra ela só aparecem para quem pode abrir. */
  readonly auth = inject(AuthService);

  readonly dias = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];

  /** Lado do mosaico: 2 → 4 tiles (1 ao vivo + 3), 3 → 9 (1 + 8). */
  readonly layout = signal<2 | 3>(Mosaico.lerLayout());
  readonly totalTiles = computed(() => this.layout() * this.layout());
  /** Quantos tiles de "próximo" cabem (tira o do ao vivo). */
  readonly qtdProximos = computed(() => this.totalTiles() - 1);

  readonly loading = signal(true);
  readonly erro = signal<string | null>(null);
  /** Relógio HH:MM:SS do servidor (atualizado a cada segundo). */
  readonly relogio = signal('--:--:--');
  /** Programa que está no ar agora (badge do tile ao vivo). */
  readonly noAr = signal<BlocoOutput | null>(null);
  readonly proximos = signal<TileProximo[]>([]);
  /** Único tile com som por vez: 'vivo' ou o id do bloco do preview. */
  readonly tileSom = signal<number | 'vivo' | null>(null);
  /** Referência ao player do tile ao vivo (para calá-lo quando um preview fala). */
  private readonly livePlayer = viewChild(PlayerAoVivo);
  /** Células vazias quando a grade não alcança o total de tiles. */
  readonly preencher = computed(() => {
    const falta = this.totalTiles() - 1 - this.proximos().length;
    return Array.from({ length: Math.max(0, falta) }, (_, i) => i);
  });

  private blocos: BlocoOutput[] = [];
  private gradeAtivaId: number | null = null;
  private timer: any;
  private ticks = 0;

  ngOnInit(): void {
    this.relogio.set(this.formatarRelogio());
    this.timer = setInterval(() => {
      this.relogio.set(this.formatarRelogio());
      // Reavalia a grade a cada 30 s: entra/sai bloco do ar e a lista anda.
      if (++this.ticks >= 30) {
        this.ticks = 0;
        this.calcular();
      }
    }, 1000);
    this.carregar();
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    // Limpa todos os intervals setInterval de vídeos de preview
    for (const [v, intervalId] of this._previewIntervals) {
      clearInterval(intervalId);
    }
    this._previewIntervals.clear();
    // Limpa todos os listeners de timeupdate de vídeos de preview
    for (const [v, listener] of this._previewTimeupds) {
      v.removeEventListener('timeupdate', listener);
    }
    this._previewTimeupds.clear();
  }

  /** Alterna 2×2 ↔ 3×3 (persistido no navegador). */
  alternarLayout(): void {
    const novo: 2 | 3 = this.layout() === 2 ? 3 : 2;
    this.layout.set(novo);
    try {
      localStorage.setItem(Mosaico.CHAVE_LAYOUT, String(novo));
    } catch { /* sem storage: fica na sessão */ }
    this.calcular();
  }

  /** URL do preview 360p (transcodificação sob demanda, mudo no tile). */
  previewUrl(arquivoId: number): string {
    return `${this.tvService.streamUrl(arquivoId)}?altura=360&bitrate=250`;
  }

  capaUrl(bloco: BlocoOutput): string | null {
    return this.tvService.getProgramaCapaUrl(bloco.aPrograma?.aId);
  }

  /**
   * O stream 360p não aceita seek, então o `loop` nativo não volta ao começo:
   * no `ended` remonta a URL (com cache-buster) e toca de novo.
   */
  reiniciarPreview(ev: Event): void {
    const v = ev.target as HTMLVideoElement | null;
    if (!v) return;
    const src = v.getAttribute('src');
    if (!src) return;
    this.recarregarVideo(v, src);
  }

  /**
   * `error` no preview: o ffmpeg da transcodificação sob demanda morre às
   * vezes no meio (MEDIA_ERR_DECODE). Tenta de novo com cache-buster, com
   * backoff e no máximo 3 vezes — depois disso a capa fica no lugar.
   */
  onPreviewError(ev: Event, blocoId: number): void {
    const v = ev.target as HTMLVideoElement | null;
    if (!v) return;
    const tentativas = this.tentativasPreview.get(blocoId) ?? 0;
    if (tentativas >= 3) return;
    this.tentativasPreview.set(blocoId, tentativas + 1);
    const src = v.getAttribute('src');
    if (!src) return;
    window.setTimeout(() => {
      // Saiu da tela antes do retry: não ressuscita um tile removido.
      if (!v.isConnected) return;
      this.recarregarVideo(v, src);
    }, 700 * (tentativas + 1));
  }

  /** Toca de novo depois do `playing`: zera o contador de retries. */
  limparTentativas(blocoId: number): void {
    this.tentativasPreview.delete(blocoId);
  }

  /**
   * Recarrega a source do preview com cache-buster. Usado só em `error`/`ended`:
   * chamar isto a cada `playing` reinicia a requisição sem parar e o vídeo
   * nunca sai do readyState 0.
   */
  recarregarVideo(v: HTMLVideoElement, src: string): void {
    const base = src.split('&r=')[0];
    v.removeAttribute('src');
    v.load();
    v.setAttribute('src', `${base}&r=${Date.now()}`);
    v.load();
    v.play().catch(() => { /* autoplay recusado: o tile fica no último quadro */ });
  }

  /** Limpa o listener de timeupdate de um vídeo quando o tile é removido. */
  private limparTimeupd(v: HTMLVideoElement): void {
    // Limpa o interval setInterval se houver
    const intervalId = this._previewIntervals.get(v);
    if (intervalId !== undefined) {
      clearInterval(intervalId);
      this._previewIntervals.delete(v);
    }
    // Remove o event listener timeupdate se houver
    const old = this._previewTimeupds.get(v);
    if (old) {
      v.removeEventListener('timeupdate', old);
      this._previewTimeupds.delete(v);
    }
  }

  private readonly _previewTimeupds = new Map<HTMLVideoElement, EventListener>();
  private readonly _previewIntervals = new Map<HTMLVideoElement, ReturnType<typeof setInterval>>();

  /**
   * Loop dos previews: zera o currentTime ao passar de 10s SEM tocar na source.
   * Recarregar a URL aqui (como era feito) aborta a requisição de mídia e o
   * vídeo fica preso em readyState 0 — nunca chega a tocar.
   */
  public iniciarLoopPreview(tile: TileProximo, videoElement: HTMLVideoElement): void {
    // O tile ao vivo é o player real: nunca entra no loop dos previews.
    if (videoElement.closest('app-player-ao-vivo')) return;
    if (this._previewIntervals.has(videoElement)) return;
    const intervalId = setInterval(() => {
      try {
        if (videoElement.currentTime >= 10) {
          videoElement.currentTime = 0;
        }
      } catch {
        clearInterval(intervalId);
        this._previewIntervals.delete(videoElement);
      }
    }, 500);
    this._previewIntervals.set(videoElement, intervalId);
  }

  /**
   * Botão 🔊 do preview: liga o som do tile (um por vez — o ao vivo é calado)
   * sem seguir o link do tile (que abre a grade).
   */
  alternarSomPreview(ev: Event, tile: TileProximo, video: HTMLVideoElement): void {
    ev.preventDefault();
    ev.stopPropagation();
    const id = tile.bloco.aId;
    const ligando = this.tileSom() !== id;
    this.tileSom.set(ligando ? id : null);
    if (ligando) {
      // Só um tile fale por vez: cala o ao vivo.
      this.livePlayer()?.definirMudo(true);
      video.muted = false;
      video.play().catch(() => { /* sem gesto: volta a ficar mudo */ });
    } else {
      video.muted = true;
    }
  }

  /** Som do tile ao vivo ligado (saída do player): cala todos os previews. */
  onSomVivo(ligado: boolean): void {
    if (ligado) this.tileSom.set('vivo');
    else if (this.tileSom() === 'vivo') this.tileSom.set(null);
  }

  /** Esconde o tile se a capa não existir (mostra só o fundo). */
  capaErro(ev: Event): void {
    const img = ev.target as HTMLImageElement | null;
    if (img) img.style.display = 'none';
  }

  private readonly tentativasPreview = new Map<number, number>();

  private static readonly CHAVE_LAYOUT = 'tv-mosaico-layout';

  private static lerLayout(): 2 | 3 {
    try {
      return localStorage.getItem(Mosaico.CHAVE_LAYOUT) === '3' ? 3 : 2;
    } catch {
      return 2;
    }
  }

  private carregar(): void {
    this.loading.set(true);
    this.tvService.listGrades(0, 50).subscribe({
      next: (res) => {
        this.gradeAtivaId = res.aGrades.find((g: GradeOutput) => g.aGradeAtiva)?.aId ?? null;
        this.tvService.listBlocos(0, 10000, this.gradeAtivaId ?? undefined).subscribe({
          next: (blocos) => {
            this.blocos = blocos.aBlocos.filter(b => b.aStatusCode === 'AT' && b.aHorario);
            this.calcular();
            this.loading.set(false);
          },
          error: () => {
            this.erro.set('Não foi possível carregar a grade.');
            this.loading.set(false);
          },
        });
      },
      error: () => {
        // Sem grades dá pra seguir com a grade inteira.
        this.tvService.listBlocos(0, 10000).subscribe({
          next: (blocos) => {
            this.blocos = blocos.aBlocos.filter(b => b.aStatusCode === 'AT' && b.aHorario);
            this.calcular();
            this.loading.set(false);
          },
          error: () => {
            this.erro.set('Não foi possível carregar a grade.');
            this.loading.set(false);
          },
        });
      },
    });
  }

  /**
   * Reavalia o que está no ar e a lista de próximos (mesma varredura de dias
   * do player: de dentro do dia para fora, para 20:30…23:30 virem antes de
   * 00:00 do dia seguinte).
   */
  private calcular(): void {
    if (this.blocos.length === 0) return;

    const agora = this.serverTime.now();
    const relogio = this.formatarRelogio().substring(0, 5);
    const dayNum = this.serverTime.getDayOfWeek();
    const nowIdx = dayNum === 0 ? 6 : dayNum - 1;

    const porDia = (idx: number): BlocoOutput[] =>
      this.blocos
        .filter(b => b.aDiaSemanaDesc === this.dias[idx])
        .sort((a, b) => (a.aHorario ?? '').localeCompare(b.aHorario ?? ''));

    const doDia = porDia(nowIdx);
    // Último bloco que já começou hoje (o do tile ao vivo).
    const atual = doDia.filter(b => (b.aHorario ?? '').substring(0, 5) <= relogio).pop() ?? null;
    this.noAr.set(atual);

    const limite = this.qtdProximos();
    const result: TileProximo[] = [];
    for (let offset = 0; offset < 7 && result.length < limite; offset++) {
      const candidatos = offset === 0
        // `>`: o que começou agora já está no tile ao vivo.
        ? doDia.filter(b => (b.aHorario ?? '').substring(0, 5) > relogio)
        : porDia((nowIdx + offset) % 7);
      for (const b of candidatos) {
        if (result.length >= limite) break;
        result.push({ bloco: b, arquivoId: null });
      }
    }

    this.proximos.set(result);
    this.carregarPreviews(result);
  }

  /** Busca o primeiro episódio de cada programa dos próximos tiles. */
  private carregarPreviews(tiles: TileProximo[]): void {
    const pids = [...new Set(
      tiles.map(t => t.bloco.aPrograma?.aId).filter((id): id is number => !!id),
    )];
    // Programs já consultados entram direto do cache (inclusive os sem arquivo).
    const mapa = new Map<number, number | null>();
    const faltando: number[] = [];
    for (const pid of pids) {
      if (this.previewPorPrograma.has(pid)) mapa.set(pid, this.previewPorPrograma.get(pid) ?? null);
      else faltando.push(pid);
    }

    const aplicar = (m: Map<number, number | null>) => {
      this.proximos.set(this.proximos().map(t => {
        const pid = t.bloco.aPrograma?.aId;
        return pid && m.has(pid) ? { ...t, arquivoId: m.get(pid) ?? null } : t;
      }));
    };

    if (faltando.length === 0) {
      aplicar(mapa);
      return;
    }

    this.tvService.listPrimeirosEpisodiosPorPrograma(faltando, 1, 0).subscribe({
      next: (eps) => {
        for (const pid of faltando) mapa.set(pid, null);
        for (const e of eps) mapa.set(e.aProgramaId, e.aArquivoId);
        for (const [pid, arq] of mapa) this.previewPorPrograma.set(pid, arq);
        aplicar(mapa);
      },
      error: () => { /* sem preview: o tile fica com a capa */ },
    });
  }

  private readonly previewPorPrograma = new Map<number, number | null>();

  private formatarRelogio(): string {
    const d = this.serverTime.now();
    const p = (n: number) => n.toString().padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
}
