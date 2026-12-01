import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { environment } from '../../../../environments/environment';

export interface ChatMensagem {
  aId: number;
  /** Sala do chat (id da linha; 'geral' no ao-vivo sem linha escolhida). */
  aSala: string;
  aApelido: string;
  aTexto: string;
  /** epoch millis (o servidor manda o horário em UTC). */
  aCriadoEm: number;
  /** true quando um admin substituiu o texto pela frase de moderação. */
  aApagada: boolean;
  /** null em mensagens antigas sem autor registrado (sem botão de banimento). */
  aBanido: boolean | null;
  /** true nas mensagens de admin: contas admin nunca são banidas do chat. */
  aAutorAdmin: boolean;
}

interface ChatHistorico {
  aMensagens: ChatMensagem[];
}

interface ChatLimpeza {
  /** Sala que foi limpa; as outras linhas não são afetadas. */
  aSala: string;
  /** epoch millis do servidor, no mesmo instante do evento SSE. */
  aLimpoEm: number;
}

export interface ChatApelido {
  aApelido: string;
  aPersonalizado: boolean;
}

export interface ChatBanimento {
  aUsuarioUuid: string;
  aNome: string;
  aLogin: string;
  /** epoch millis em que o banimento foi feito. */
  aBanidoEm: number;
}

interface ChatBanimentos {
  aBanimentos: ChatBanimento[];
}

interface ChatStatus {
  aBanido: boolean;
}

interface ChatBanimentoResultado {
  aSala: string;
  aUsuarioUuid: string;
  aBanido: boolean;
  aMensagens: ChatMensagem[];
}

const LIMITE_LOCAL = 150;
export const APELIDO_MAX = 24;
export const CHAT_SALA_GERAL = 'geral';

/** Duração do fade de saída/entrada e tempo em que o aviso fica visível. */
const FADE_LIMPEZA_MS = 320;
const AVISO_LIMPEZA_MS = 1500;

/** `saindo`: mensagens antigas sumindo; `aviso`: aviso visível. */
export type FaseLimpeza = 'normal' | 'saindo' | 'aviso' | 'saindo-aviso';

/**
 * Chat ao vivo: histórico no banco (GET) + mensagens novas por SSE.
 * É singleton (providedIn root): as duas instâncias visuais do player —
 * desktop e celular — compartilham a mesma conexão e a mesma lista da sala
 * atual. Cada linha vermelha tem uma sala própria; trocar de linha reconecta
 * o SSE e troca o histórico, sem misturar mensagens.
 * O apelido enviado vem da conta logada (JWT); o usuário pode personalizar
 * esse nome, mas nunca escolhe o nome de outra pessoa.
 */
@Injectable({ providedIn: 'root' })
export class ChatService implements OnDestroy {

  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.API_URL + '/api/v1/chat';

  /** Sala atual do chat: `geral` ou o id da linha vermelha aberta. */
  readonly sala = signal(CHAT_SALA_GERAL);

  readonly mensagens = signal<ChatMensagem[]>([]);
  readonly conectado = signal(false);
  readonly enviando = signal(false);
  readonly apagando = signal(false);
  readonly limpando = signal(false);
  readonly faseLimpeza = signal<FaseLimpeza>('normal');
  readonly erro = signal('');

  readonly apelido = signal('');
  readonly apelidoPersonalizado = signal(false);
  readonly carregandoApelido = signal(false);
  readonly salvandoApelido = signal(false);
  readonly erroApelido = signal('');

  /** Banimento é só do chat: a conta continua normal no site. */
  readonly banido = signal(false);
  readonly banimentos = signal<ChatBanimento[]>([]);
  readonly carregandoBanimentos = signal(false);
  readonly banindoUuid = signal('');
  readonly banindoMensagemId = signal<number | null>(null);
  readonly erroBanimentos = signal('');

  private es: EventSource | null = null;
  private iniciado = false;
  private primeiraAbertura = true;
  /** Mensagens com data igual ou anterior a esta foram limpas no servidor. */
  private limpoEm = 0;
  private apelidoCarregado = false;
  private apelidoEmCarga = false;
  private statusCarregado = false;
  private statusEmCarga = false;
  /** Descarta respostas de apelido que voltam depois de logout ou troca. */
  private apelidoVersao = 0;
  private limpezaTimers: ReturnType<typeof setTimeout>[] = [];
  /** Mensagens que chegaram durante o fade e só aparecem depois do aviso. */
  private mensagensPendentes: ChatMensagem[] = [];

  /** Chamado pelo componente ao entrar na página (ou trocar de linha).
   *  Idempotente na mesma sala; reconecta e troca o histórico ao mudar. */
  iniciar(sala: string = CHAT_SALA_GERAL): void {
    if (typeof EventSource === 'undefined') return;
    const novaSala = this.normalizarSala(sala);
    if (this.iniciado && this.sala() === novaSala) return;

    if (this.iniciado) this.desconectar();
    this.sala.set(novaSala);
    this.iniciado = true;
    this.primeiraAbertura = true;
    this.mensagens.set([]);
    this.limpoEm = 0;
    this.mensagensPendentes = [];
    this.faseLimpeza.set('normal');
    this.erro.set('');
    this.cancelarTimersLimpeza();
    this.carregarHistorico();
    this.conectar();
  }

  /** Fecha o SSE da sala atual (também usado no destroy do singleton). */
  private desconectar(): void {
    this.es?.close();
    this.es = null;
    this.iniciado = false;
    this.conectado.set(false);
  }

  /** Mesma normalização do backend: sem caracteres de URL e no máximo 100. */
  private normalizarSala(valor: string | null | undefined): string {
    const sala = (valor ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '_');
    return sala ? sala.slice(0, 100) : CHAT_SALA_GERAL;
  }

  ngOnDestroy(): void {
    this.desconectar();
    this.cancelarTimersLimpeza();
  }

  /** Lê o apelido da conta logada. Idempotente; as duas instâncias do chat chamam. */
  carregarApelido(): void {
    if (this.apelidoCarregado || this.apelidoEmCarga) return;
    const versao = ++this.apelidoVersao;
    this.apelidoEmCarga = true;
    this.carregandoApelido.set(true);
    this.erroApelido.set('');

    this.http.get<ChatApelido>(`${this.baseUrl}/apelido`).subscribe({
      next: (res) => {
        if (versao !== this.apelidoVersao) return;
        this.apelido.set(this.normalizarApelido(res?.aApelido));
        this.apelidoPersonalizado.set(Boolean(res?.aPersonalizado));
        this.apelidoCarregado = true;
        this.apelidoEmCarga = false;
        this.carregandoApelido.set(false);
      },
      error: () => {
        if (versao !== this.apelidoVersao) return;
        this.apelidoEmCarga = false;
        this.carregandoApelido.set(false);
      },
    });
  }

  /** Chamado ao sair: limpa o nome personalizado e invalida respostas em voo. */
  limparApelido(): void {
    this.apelidoVersao++;
    this.apelido.set('');
    this.apelidoPersonalizado.set(false);
    this.erroApelido.set('');
    this.apelidoCarregado = false;
    this.apelidoEmCarga = false;
    this.carregandoApelido.set(false);
    this.salvandoApelido.set(false);
  }

  /** Salva apenas o apelido da conta autenticada (uuid vem do JWT no backend). */
  alterarApelido(nome: string, aoSalvar?: () => void): void {
    const apelido = this.normalizarApelido(nome);
    if (this.salvandoApelido()) return;
    if (this.banido()) {
      this.erroApelido.set('Sua conta está banida do chat.');
      return;
    }

    const versao = ++this.apelidoVersao;
    this.salvandoApelido.set(true);
    this.erroApelido.set('');

    this.http.put<ChatApelido>(`${this.baseUrl}/apelido`, { aApelido: apelido }).subscribe({
      next: (res) => {
        if (versao !== this.apelidoVersao) return;
        this.apelido.set(this.normalizarApelido(res?.aApelido));
        this.apelidoPersonalizado.set(Boolean(res?.aPersonalizado));
        this.apelidoCarregado = true;
        this.salvandoApelido.set(false);
        aoSalvar?.();
      },
      error: (err: HttpErrorResponse) => {
        if (versao !== this.apelidoVersao) return;
        this.erroApelido.set(err.status === 400
          ? `Use de 1 a ${APELIDO_MAX} caracteres.`
          : 'Não foi possível salvar o nome. Tente novamente.');
        this.salvandoApelido.set(false);
      },
    });
  }

  private normalizarApelido(valor: string | null | undefined): string {
    return (valor ?? '').trim().replace(/\s+/g, ' ').slice(0, APELIDO_MAX);
  }

  /** Estado do banimento da conta logada. As duas instâncias do chat chamam;
   *  o SSE usa `forcar` para atualizar sem depender da primeira carga. */
  carregarStatus(forcar = false): void {
    if (!forcar && (this.statusCarregado || this.statusEmCarga)) return;
    this.statusEmCarga = true;

    this.http.get<ChatStatus>(`${this.baseUrl}/status`).subscribe({
      next: (res) => {
        this.banido.set(Boolean(res?.aBanido));
        this.statusCarregado = true;
        this.statusEmCarga = false;
      },
      error: () => {
        this.statusEmCarga = false;
      },
    });
  }

  limparStatus(): void {
    this.banido.set(false);
    this.statusCarregado = false;
    this.statusEmCarga = false;
  }

  /** Lista de banidos para o painel do admin. `silencioso` evita mostrar erro
   *  para espectadores comuns quando o SSE dispara uma mudança. */
  carregarBanimentos(silencioso = false): void {
    if (this.carregandoBanimentos()) return;
    this.carregandoBanimentos.set(true);
    if (!silencioso) this.erroBanimentos.set('');

    this.http.get<ChatBanimentos>(`${this.baseUrl}/banimentos`).subscribe({
      next: (res) => {
        this.banimentos.set(res?.aBanimentos ?? []);
        this.carregandoBanimentos.set(false);
      },
      error: () => {
        this.carregandoBanimentos.set(false);
        if (!silencioso) this.erroBanimentos.set('Não foi possível carregar os banimentos.');
      },
    });
  }

  /** Banimento de uma conta no chat (admin). O uuid vem da lista de usuários;
   *  a identidade do admin vem do JWT no backend. */
  banir(uuid: string): void {
    if (!uuid || this.banindoUuid() || this.banindoMensagemId() !== null) return;
    this.banindoUuid.set(uuid);
    this.erroBanimentos.set('');

    this.http.post<ChatBanimentoResultado>(`${this.baseUrl}/banimentos`,
      { aUsuarioUuid: uuid }, { params: { sala: this.sala() } }).subscribe({
      next: (res) => this.aplicarBanimento(res),
      error: (err: HttpErrorResponse) => {
        this.erroBanimentos.set(this.mensagemErro(err, 'Não foi possível banir a conta.'));
        this.banindoUuid.set('');
      },
    });
  }

  desbanir(uuid: string): void {
    if (!uuid || this.banindoUuid() || this.banindoMensagemId() !== null) return;
    this.banindoUuid.set(uuid);
    this.erroBanimentos.set('');

    this.http.delete<ChatBanimentoResultado>(`${this.baseUrl}/banimentos/${encodeURIComponent(uuid)}`,
      { params: { sala: this.sala() } }).subscribe({
      next: (res) => this.aplicarBanimento(res),
      error: (err: HttpErrorResponse) => {
        this.erroBanimentos.set(this.mensagemErro(err, 'Não foi possível desbanir a conta.'));
        this.banindoUuid.set('');
      },
    });
  }

  /** Botão à esquerda do nome: o backend resolve o autor pelo id da mensagem. */
  banirPorMensagem(id: number): void {
    if (!id || this.banindoMensagemId() !== null || this.banindoUuid()) return;
    this.banindoMensagemId.set(id);
    this.erro.set('');

    this.http.post<ChatBanimentoResultado>(`${this.baseUrl}/mensagens/${id}/banir`, null,
      { params: { sala: this.sala() } }).subscribe({
      next: (res) => this.aplicarBanimento(res),
      error: (err: HttpErrorResponse) => {
        this.erro.set(this.mensagemErro(err, 'Não foi possível banir o usuário desta mensagem.'));
        this.banindoMensagemId.set(null);
      },
    });
  }

  desbanirPorMensagem(id: number): void {
    if (!id || this.banindoMensagemId() !== null || this.banindoUuid()) return;
    this.banindoMensagemId.set(id);
    this.erro.set('');

    this.http.delete<ChatBanimentoResultado>(`${this.baseUrl}/mensagens/${id}/banir`,
      { params: { sala: this.sala() } }).subscribe({
      next: (res) => this.aplicarBanimento(res),
      error: (err: HttpErrorResponse) => {
        this.erro.set(this.mensagemErro(err, 'Não foi possível desbanir o usuário desta mensagem.'));
        this.banindoMensagemId.set(null);
      },
    });
  }

  /** Atualiza as mensagens devolvidas pela ação e recarrega a lista do painel. */
  private aplicarBanimento(res: ChatBanimentoResultado | null | undefined): void {
    this.banindoUuid.set('');
    this.banindoMensagemId.set(null);
    // A resposta pode chegar depois de uma troca de sala: nunca mistura linhas.
    if (!res?.aSala || res.aSala === this.sala()) this.adicionar(res?.aMensagens ?? []);
    this.carregarBanimentos(true);
  }

  private mensagemErro(err: HttpErrorResponse, fallback: string): string {
    const erros = err?.error?.erros ?? err?.error?.errors;
    if (Array.isArray(erros) && erros.length > 0 && erros[0]?.message) {
      return String(erros[0].message);
    }
    return fallback;
  }

  enviar(texto: string): void {
    const mensagem = texto.trim();
    if (!mensagem || this.enviando()) return;
    if (this.banido()) {
      this.erro.set('Sua conta está banida do chat.');
      return;
    }
    this.enviando.set(true);
    this.erro.set('');
    this.http.post<ChatMensagem>(this.baseUrl,
      { aTexto: mensagem, aSala: this.sala() }).subscribe({
      next: (m) => {
        this.adicionar([m]);
        this.enviando.set(false);
      },
      error: (err: HttpErrorResponse) => {
        this.erro.set(err.status === 401 || err.status === 403
          ? 'Entre na sua conta para enviar mensagens.'
          : 'Não foi possível enviar. Tente novamente.');
        this.enviando.set(false);
      },
    });
  }

  /** Moderação (admin): o backend troca o texto e publica o evento SSE. */
  apagar(id: number): void {
    if (!id || this.apagando()) return;
    this.apagando.set(true);
    this.erro.set('');
    this.http.delete<ChatMensagem>(`${this.baseUrl}/${id}`).subscribe({
      next: (m) => {
        this.adicionar([m]);
        this.apagando.set(false);
      },
      error: (err: HttpErrorResponse) => {
        this.erro.set(err.status === 401 || err.status === 403
          ? 'Sua conta não tem permissão para apagar mensagens.'
          : 'Não foi possível apagar a mensagem. Tente novamente.');
        this.apagando.set(false);
      },
    });
  }

  /** Moderação (admin): apaga fisicamente todas as mensagens e publica SSE. */
  limpar(): void {
    if (this.limpando()) return;
    this.limpando.set(true);
    this.erro.set('');
    this.http.delete<ChatLimpeza>(`${this.baseUrl}/todos`,
      { params: { sala: this.sala() } }).subscribe({
      next: (res) => {
        if (res?.aSala && res.aSala !== this.sala()) return;
        this.aplicarLimpeza(res?.aLimpoEm ?? Date.now());
        this.limpando.set(false);
      },
      error: (err: HttpErrorResponse) => {
        this.erro.set(err.status === 401 || err.status === 403
          ? 'Sua conta não tem permissão para limpar o chat.'
          : 'Não foi possível limpar o chat. Tente novamente.');
        this.limpando.set(false);
      },
    });
  }

  private carregarHistorico(): void {
    const sala = this.sala();
    this.http.get<ChatHistorico>(this.baseUrl,
      { params: { limite: '100', sala } }).subscribe({
      next: (res) => {
        // Requisição antiga pode voltar depois da troca de sala.
        if (sala !== this.sala()) return;
        this.adicionar(res?.aMensagens ?? []);
      },
      error: () => { },
    });
  }

  private conectar(): void {
    const sala = this.sala();
    this.es = new EventSource(`${this.baseUrl}/events?sala=${encodeURIComponent(sala)}`);
    this.es.onopen = () => {
      this.conectado.set(true);
      // Reconexão pode ter perdido mensagens: o histórico é idempotente.
      if (!this.primeiraAbertura) this.carregarHistorico();
      this.primeiraAbertura = false;
    };
    this.es.onerror = () => this.conectado.set(false);
    this.es.addEventListener('conectado', () => this.conectado.set(true));
    this.es.addEventListener('mensagem', (ev) => {
      try {
        const msg = JSON.parse((ev as MessageEvent<string>).data) as ChatMensagem;
        this.adicionar([msg]);
      } catch { /* evento malformado: ignora */ }
    });
    this.es.addEventListener('mensagem-atualizada', (ev) => {
      try {
        const msg = JSON.parse((ev as MessageEvent<string>).data) as ChatMensagem;
        this.adicionar([msg]);
      } catch { /* evento malformado: ignora */ }
    });
    this.es.addEventListener('mensagens-atualizadas', (ev) => {
      try {
        const atualizadas = JSON.parse((ev as MessageEvent<string>).data) as ChatHistorico;
        this.adicionar(atualizadas?.aMensagens ?? []);
      } catch { /* evento malformado: ignora */ }
    });
    this.es.addEventListener('chat-limpo', (ev) => {
      try {
        const limpeza = JSON.parse((ev as MessageEvent<string>).data) as ChatLimpeza;
        if (limpeza.aSala && limpeza.aSala !== this.sala()) return;
        this.aplicarLimpeza(limpeza.aLimpoEm);
      } catch { /* evento malformado: ignora */ }
    });
    this.es.addEventListener('chat-banimento', () => {
      // Cada cliente recarrega seu status; o painel do admin recarrega a lista.
      this.carregarStatus(true);
      this.carregarBanimentos(true);
    });
  }

  /**
   * Fade-out das mensagens atuais → aviso "chat limpo por um moderador" →
   * fade-out do aviso → estado vazio (ou mensagens novas que chegaram nesse
   * intervalo). Tanto a resposta do admin quanto o SSE dos demais espectadores
   * chegam aqui; o timestamp evita tocar a animação duas vezes.
   */
  private aplicarLimpeza(limpoEm: number): void {
    if (!Number.isFinite(limpoEm) || limpoEm <= this.limpoEm) return;
    this.limpoEm = limpoEm;
    this.cancelarTimersLimpeza();
    this.mensagensPendentes = [];
    this.faseLimpeza.set('saindo');

    this.limpezaTimers.push(setTimeout(() => {
      this.mensagens.set([]);
      this.faseLimpeza.set('aviso');

      this.limpezaTimers.push(setTimeout(() => {
        this.faseLimpeza.set('saindo-aviso');

        this.limpezaTimers.push(setTimeout(() => {
          this.faseLimpeza.set('normal');
          const pendentes = this.mensagensPendentes;
          this.mensagensPendentes = [];
          this.adicionar(pendentes);
        }, FADE_LIMPEZA_MS));
      }, AVISO_LIMPEZA_MS));
    }, FADE_LIMPEZA_MS));
  }

  private cancelarTimersLimpeza(): void {
    for (const timer of this.limpezaTimers) clearTimeout(timer);
    this.limpezaTimers = [];
  }

  /** Mescla por id: mensagem repetida atualiza (moderação), não duplica. */
  private adicionar(novas: ChatMensagem[]): void {
    if (!novas?.length) return;

    // Defesa final: nenhuma mensagem de outra linha entra na lista atual.
    const daSala = novas.filter(m => (m?.aSala ?? CHAT_SALA_GERAL) === this.sala());
    if (!daSala.length) return;

    // Durante a transição as mensagens ficam guardadas para aparecerem depois.
    if (this.faseLimpeza() !== 'normal') {
      for (const m of daSala) {
        if (m?.aId && m.aCriadoEm > this.limpoEm) this.mensagensPendentes.push(m);
      }
      return;
    }

    const porId = new Map(this.mensagens().map(m => [m.aId, m]));
    for (const m of daSala) {
      // Depois de uma limpeza, ignorar mensagens salvas antes dela.
      if (m?.aId && m.aCriadoEm > this.limpoEm) porId.set(m.aId, m);
    }
    const todas = [...porId.values()].sort((a, b) => a.aId - b.aId);
    this.mensagens.set(todas.slice(-LIMITE_LOCAL));
  }
}
