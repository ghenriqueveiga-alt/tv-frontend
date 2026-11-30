import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { HttpEventType } from '@angular/common/http';
import { TvService, BlocoOutput, ArquivoOutput } from '../../services/tv.service';
import {
  PropagandaService,
  PropagandaOutput,
  PropagandaPosicaoCode,
  CreatePropagandaLoteResult,
} from '../../services/propaganda.service';
import { extrairYoutubeId } from '../../utils/youtube';
import { AuthService } from '../../../../core/services/auth.service';

/** Extensões aceitas para o vídeo da propaganda (a mesma lista do backend). */
const EXTENSOES_VIDEO = ['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv',
                         '.mpg', '.mpeg', '.m4v', '.wmv', '.rmvb'];

/** Dias que o lote do backend aceita (código → nome). */
const DIAS: { code: string; nome: string }[] = [
  { code: 'SE', nome: 'Segunda' },
  { code: 'TE', nome: 'Terça' },
  { code: 'QA', nome: 'Quarta' },
  { code: 'QI', nome: 'Quinta' },
  { code: 'SX', nome: 'Sexta' },
  { code: 'SA', nome: 'Sábado' },
  { code: 'DO', nome: 'Domingo' },
];

/**
 * Página de cadastro de propagandas em LOTE.
 *
 * Usa todos os campos da propaganda (nome, duração, vídeo por arquivo ou URL
 * do YouTube, posição TO/BA, página da grade e ordem) e replica a peça nos
 * dias escolhidos via `POST /api/v1/propaganda/lote`: o alvo de cada dia é o
 * bloco no MESMO horário do bloco base (mesma grade/página) — dias sem bloco
 * naquele horário voltam em "ignorados" sem derrubar o lote. A criação é uma
 * transação única no backend.
 */
@Component({
  selector: 'app-propagandas',
  imports: [RouterLink, FormsModule],
  templateUrl: './propagandas.html',
  styleUrl: './propagandas.css',
})
export class Propagandas implements OnInit {

  readonly propagandaService = inject(PropagandaService);
  private readonly tvService = inject(TvService);
  /** A grade é de admin: o link só aparece para quem pode abrir a rota. */
  readonly auth = inject(AuthService);

  // ── Formulário ────────────────────────────────────────────────────────
  readonly nome = signal('');
  readonly duracao = signal('');
  /** URL de vídeo externo (YouTube) colada pelo usuário (alternativa ao arquivo). */
  readonly urlVideo = signal('');
  readonly youtubeBuscando = signal(false);
  private ytToken = 0;
  private ytTimer: ReturnType<typeof setTimeout> | null = null;

  readonly arquivoSel = signal<ArquivoOutput | null>(null);
  readonly enviando = signal(false);
  readonly uploadPct = signal<number | null>(null);
  readonly detectando = signal(false);
  readonly duracaoFalhou = signal(false);

  readonly posicao = signal<PropagandaPosicaoCode>('BA');
  readonly pagina = signal(0);
  /** Ordem na fila: vazio = o backend coloca no fim (nextOrdem). */
  readonly ordem = signal<number | null>(null);

  readonly blocos = signal<BlocoOutput[]>([]);
  readonly blocoBaseId = signal<number | null>(null);
  readonly dias = signal<string[]>([...DIAS.map(d => d.code)]);
  readonly diaOpcoes = DIAS;

  // ── Estado ────────────────────────────────────────────────────────────
  readonly saving = signal(false);
  readonly erro = signal('');
  readonly resultado = signal<CreatePropagandaLoteResult | null>(null);

  // ── Lista de ativas ───────────────────────────────────────────────────
  readonly lista = signal<PropagandaOutput[]>([]);
  readonly listaCarregando = signal(false);

  ngOnInit(): void {
    this.carregarBlocos();
    this.carregarLista();
  }

  get diasSelecionados(): string[] {
    return this.dias();
  }

  alternarDia(code: string): void {
    const atual = this.dias();
    this.dias.set(atual.includes(code) ? atual.filter(d => d !== code) : [...atual, code]);
  }

  /** Título do bloco base escolhido (para confirmar o horário do lote). */
  blocoBase(): BlocoOutput | null {
    return this.blocos().find(b => b.aId === this.blocoBaseId()) ?? null;
  }

  /** Label de um bloco no seletor: horário, programa e dia. */
  rotuloBloco(b: BlocoOutput): string {
    const horario = (b.aHorario ?? '').substring(0, 5);
    const programa = b.aPrograma?.aNome ?? '—';
    const dia = b.aDiaSemanaDesc ?? '';
    return `${horario} · ${programa} · ${dia}`;
  }

  private carregarBlocos(): void {
    this.tvService.listBlocos(0, 1000).subscribe({
      next: res => {
        const blocos = (res.aBlocos ?? [])
          .filter(b => b.aStatusCode === 'AT' && b.aHorario)
          .sort((a, b) => ((a.aHorario ?? '').localeCompare(b.aHorario ?? '')
            || (a.aDiaSemanaDesc ?? '').localeCompare(b.aDiaSemanaDesc ?? '')));
        this.blocos.set(blocos);
        if (this.blocoBaseId() === null && blocos.length) {
          this.blocoBaseId.set(blocos[0].aId);
        }
      },
      error: () => this.erro.set('Não foi possível carregar os blocos da grade.'),
    });
  }

  // ── Vídeo: upload ─────────────────────────────────────────────────────

  /** Escolheu o arquivo: valida a extensão, lê a duração e envia. */
  onArquivoSelecionado(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    const ext = this.extensaoDe(file.name);
    if (!EXTENSOES_VIDEO.includes(ext)) {
      this.erro.set(`Formato não suportado${ext ? ` (${ext})` : ''}.`
        + ` Envie um vídeo: ${EXTENSOES_VIDEO.join(', ')}.`);
      return;
    }

    this.erro.set('');
    // nome e duração vêm do arquivo: zera para o novo arquivo mandar neles
    this.nome.set(file.name.replace(/\.[^.]+$/, ''));
    this.duracao.set('');
    this.detectarDuracaoLocal(file);
    this.enviarArquivo(file);
  }

  private enviarArquivo(file: File): void {
    this.enviando.set(true);
    this.uploadPct.set(0);

    this.tvService.uploadArquivo(file).subscribe({
      next: evento => {
        if (evento.type === HttpEventType.UploadProgress && evento.total) {
          this.uploadPct.set(Math.round((evento.loaded / evento.total) * 100));
        } else if (evento.type === HttpEventType.Response && evento.body) {
          this.enviando.set(false);
          this.uploadPct.set(null);
          this.arquivoSel.set(evento.body);
          // duração lida pelo ffprobe no upload: fonte que vale (mkv/avi
          // também) — sobrescreve a detectada no navegador.
          const duracao = evento.body.aDuracaoSeg;
          if (duracao && duracao > 0) {
            this.duracao.set(this.formatarDuracao(duracao));
            this.detectando.set(false);
            this.duracaoFalhou.set(false);
          }
        }
      },
      error: err => {
        this.enviando.set(false);
        this.uploadPct.set(null);
        const detalhe = typeof err?.error === 'string' && err.error.trim()
          ? err.error.trim()
          : err?.status ? 'HTTP ' + err.status : '';
        this.erro.set('Não foi possível enviar o arquivo.' + (detalhe ? ' (' + detalhe + ')' : ''));
      },
    });
  }

  /** Desassocia o vídeo enviado (a URL volta a valer como fonte). */
  limparArquivo(): void {
    if (this.enviando()) return;
    this.arquivoSel.set(null);
    this.detectando.set(false);
    this.duracaoFalhou.set(false);
  }

  /** Preenche a duração lendo os metadados do arquivo escolhido (sem subir). */
  private detectarDuracaoLocal(file: File): void {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    this.detectando.set(true);
    this.duracaoFalhou.set(false);

    let concluido = false;
    const fim = (detectou: boolean) => {
      if (concluido) return;
      concluido = true;
      // o backend pode ter chegado primeiro com a duração do ffprobe
      const jaPreenchida = this.parseDuracaoTexto(this.duracao()) !== null;
      this.detectando.set(false);
      this.duracaoFalhou.set(!(detectou || jaPreenchida));
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
    };
    video.onloadedmetadata = () => {
      const dur = video.duration;
      if (isFinite(dur) && dur > 0) {
        this.duracao.set(this.formatarDuracao(Math.round(dur)));
        fim(true);
      } else {
        fim(false);
      }
    };
    video.onerror = () => fim(false);
    video.src = url;

    // alguns formatos (mkv/avi) não entregam metadados no navegador
    setTimeout(() => fim(this.detectando()), 6000);
  }

  private extensaoDe(nome: string): string {
    const ponto = nome.lastIndexOf('.');
    return ponto < 0 ? '' : nome.slice(ponto).toLowerCase();
  }

  // ── Vídeo: URL do YouTube ─────────────────────────────────────────────

  /** URL colada: link do YouTube válido busca título+duração e preenche sozinho. */
  onUrlVideoChange(valor: string): void {
    this.urlVideo.set(valor);
    this.ytToken++;
    const token = this.ytToken;
    if (this.ytTimer) clearTimeout(this.ytTimer);

    if (!extrairYoutubeId(valor)) {
      this.youtubeBuscando.set(false);
      return;
    }

    this.youtubeBuscando.set(true);
    this.ytTimer = setTimeout(() => {
      if (token !== this.ytToken) return;
      this.propagandaService.youtubeInfo(valor.trim()).subscribe({
        next: info => {
          if (token !== this.ytToken) return;
          this.youtubeBuscando.set(false);
          if (info.aTitulo) this.nome.set(info.aTitulo);
          if (info.aDuracaoSeg && info.aDuracaoSeg > 0) {
            this.duracao.set(this.formatarDuracao(info.aDuracaoSeg));
          }
        },
        error: () => {
          if (token === this.ytToken) this.youtubeBuscando.set(false);
        },
      });
    }, 600);
  }

  // ── Envio do lote ─────────────────────────────────────────────────────

  podeSalvar(): boolean {
    return !this.saving()
      && !this.enviando()
      && this.nome().trim().length > 0
      && (this.parseDuracaoTexto(this.duracao()) ?? 0) > 0
      && this.blocoBaseId() !== null
      && this.dias().length > 0;
  }

  salvarLote(): void {
    const nome = this.nome().trim();
    const seg = this.parseDuracaoTexto(this.duracao());
    const blocoId = this.blocoBaseId();

    if (!nome || !seg || seg <= 0) {
      this.erro.set('Informe o nome e uma duração válida (ex.: 00:30).');
      return;
    }
    if (blocoId === null) {
      this.erro.set('Escolha o bloco base do lote.');
      return;
    }
    if (this.dias().length === 0) {
      this.erro.set('Marque pelo menos um dia.');
      return;
    }

    this.saving.set(true);
    this.erro.set('');
    this.resultado.set(null);

    this.propagandaService.lote({
      aBlocoId: blocoId,
      aDias: this.dias(),
      aPosicaoCode: this.posicao(),
      aNome: nome,
      aDuracaoSeg: seg,
      aArquivoId: this.arquivoSel()?.aId ?? null,
      aUrlVideo: this.urlVideo().trim() || null,
      aOrdem: this.ordem(),
      aPagina: this.pagina(),
    }).subscribe({
      next: res => {
        this.saving.set(false);
        this.resultado.set(res);
        this.carregarLista();
      },
      error: err => {
        this.saving.set(false);
        const detalhe = Array.isArray(err?.error?.aErros)
          ? err.error.aErros.join('; ')
          : typeof err?.error === 'string' && err.error.trim()
            ? err.error.trim()
            : err?.status ? 'HTTP ' + err.status : '';
        this.erro.set('Não foi possível criar o lote.' + (detalhe ? ' (' + detalhe + ')' : ''));
      },
    });
  }

  /** Limpa o formulário mantendo posição/página/dias (lotes seguidos). */
  limparFormulario(): void {
    this.nome.set('');
    this.duracao.set('');
    this.urlVideo.set('');
    this.arquivoSel.set(null);
    this.ordem.set(null);
    this.erro.set('');
    this.resultado.set(null);
    this.detectando.set(false);
    this.duracaoFalhou.set(false);
  }

  // ── Lista de ativas ───────────────────────────────────────────────────

  /** Recarrega a lista (botão ↻ da página). */
  recarregarLista(): void {
    this.carregarLista();
  }

  private carregarLista(): void {
    this.listaCarregando.set(true);
    this.propagandaService.listAll().subscribe({
      next: res => {
        this.lista.set([...(res.aPropagandas ?? [])]
          .sort((a, b) => (a.aNome ?? '').localeCompare(b.aNome ?? '') || a.aId - b.aId));
        this.listaCarregando.set(false);
      },
      error: () => {
        this.lista.set([]);
        this.listaCarregando.set(false);
      },
    });
  }

  remover(p: PropagandaOutput): void {
    this.propagandaService.remove(p.aId).subscribe({
      next: () => this.carregarLista(),
      error: () => this.erro.set('Não foi possível remover a propaganda.'),
    });
  }

  // ── Conversão ─────────────────────────────────────────────────────────

  formatarDuracao(seg: number): string {
    const total = Math.max(0, Math.round(seg ?? 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = m.toString().padStart(2, '0');
    const ss = s.toString().padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  /** "mm:ss", "h:mm:ss" ou segundos puros ("45") → segundos (null se inválido). */
  parseDuracaoTexto(txt: string): number | null {
    const t = (txt ?? '').trim();
    if (!t) return null;
    if (t.includes(':')) {
      const partes = t.split(':').map(p => parseInt(p, 10));
      if (partes.some(p => isNaN(p) || p < 0)) return null;
      if (partes.length === 2) return partes[0] * 60 + partes[1];
      if (partes.length === 3) return partes[0] * 3600 + partes[1] * 60 + partes[2];
      return null;
    }
    const n = parseInt(t, 10);
    return isNaN(n) || n <= 0 ? null : n;
  }
}
