import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { environment } from '../../../../environments/environment';
import { AuthService } from '../../../core/services/auth.service';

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

/** Texto original de uma mensagem apagada; entregue somente ao admin. */
export interface ChatMensagemOriginal {
  aId: number;
  aApelido: string;
  aTextoOriginal: string;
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

/** Conta conectada à sala; identidade e papel vêm do servidor. */
export interface ChatPresenca {
  aUsuarioUuid: string;
  aApelido: string;
  aAdmin: boolean;
  /** epoch millis do último heartbeat recebido pelo servidor. */
  aVistoEm: number;
}

interface ChatPresencaLista {
  aConectados: ChatPresenca[];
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
 * Chat ao vivo: histórico no banco via GET, reconsultado por polling curto.
 * É singleton (providedIn root): as duas instâncias visuais do player —
 * desktop e celular — compartilham a mesma lista da sala atual. Cada linha
 * vermelha tem uma sala própria; trocar de linha troca o histórico, sem
 * misturar mensagens.
 *
 * Usa polling em vez de SSE de propósito: cada aba do player abria uma
 * conexão SSE permanente e o navegador limita ~6 conexões HTTP/1.1 por
 * origem. Com 2 abas abertas o pool esgotava e os requests de carregamento
 * ficavam pendentes para sempre ("Sintonizando..."). GETs curtos não ocupam
 * conexão e permitem quantas abas o usuário quiser.
 *
 * O apelido enviado vem da conta logada (JWT); o usuário pode personalizar
 * esse nome, mas nunca escolhe o nome de outra pessoa.
 */
@Injectable({ providedIn: 'root' })
export class ChatService implements OnDestroy {

  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly baseUrl = environment.API_URL + '/api/v1/chat';

  /** Sala atual do chat: `geral` ou o id da linha vermelha aberta. */
  readonly sala = signal(CHAT_SALA_GERAL);

  readonly mensagens = signal<ChatMensagem[]>([]);
  readonly conectado = signal(false);
  readonly enviando = signal(false);
  readonly apagando = signal(false);
  readonly restaurando = signal(false);
  /** Popup do admin com o texto original de uma mensagem apagada. */
  readonly original = signal<ChatMensagemOriginal | null>(null);
  readonly carregandoOriginal = signal(false);
  readonly erroOriginal = signal('');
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

  /** Usuários conectados na sala (painel do admin). */
  readonly presencas = signal<ChatPresenca[]>([]);
  readonly carregandoPresenca = signal(false);
  readonly erroPresenca = signal('');
  /** Enquanto o painel está aberto, a lista é atualizada junto do polling. */
  readonly presencaAtiva = signal(false);

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private iniciado = false;
  /** Cada tick rebusca o histórico; a cada N ticks atualiza status/banimentos. */
  private pollTick = 0;
  private static readonly POLL_MS = 2500;
  /** Mensagens com data igual ou anterior a esta foram limpas no servidor. */
  private limpoEm = 0;
  private apelidoCarregado = false;
  private apelidoEmCarga = false;
  private statusCarregado = false;
  private statusEmCarga = false;
  private presencaEmCarga = false;
  /** Descarta respostas de apelido que voltam depois de logout ou troca. */
  private apelidoVersao = 0;
  /** Descarta respostas do popup que voltam depois de fechar/trocar de linha. */
  private originalVersao = 0;
  private limpezaTimers: ReturnType<typeof setTimeout>[] = [];
  /** Mensagens que chegaram durante o fade e só aparecem depois do aviso. */
  private mensagensPendentes: ChatMensagem[] = [];

  /** Chamado pelo componente ao entrar na página (ou trocar de linha).
   *  Idempotente na mesma sala; reconecta e troca o histórico ao mudar. */
  iniciar(sala: string = CHAT_SALA_GERAL): void {
    const novaSala = this.normalizarSala(sala);
    if (this.iniciado && this.sala() === novaSala) return;

    if (this.iniciado) this.desconectar();
    this.sala.set(novaSala);
    this.iniciado = true;
    this.mensagens.set([]);
    this.limpoEm = 0;
    this.mensagensPendentes = [];
    this.faseLimpeza.set('normal');
    this.erro.set('');
    this.presencas.set([]);
    this.erroPresenca.set('');
    this.fecharOriginal();
    this.cancelarTimersLimpeza();
    this.carregarHistorico();
    this.conectar();
    // A conta logada já entra na lista de conectados da nova sala.
    this.registrarPresenca();
  }

  /** Para o polling da sala atual (também usado no destroy do singleton). */
  private desconectar(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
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

  /** Heartbeat: anuncia a conta logada na sala atual. Silencioso de propósito;
   *  uma falha de rede só faz o usuário sumir da lista depois do TTL. */
  registrarPresenca(): void {
    if (!this.auth.isAuthenticated()) return;
    this.http.post<void>(`${this.baseUrl}/presenca`, { aSala: this.sala() })
      .subscribe({ error: () => { } });
  }

  /** Abre o painel de conectados (admin) e busca a lista da sala. */
  abrirPresenca(): void {
    if (!this.auth.isAdmin()) return;
    this.presencaAtiva.set(true);
    this.carregarPresenca();
  }

  /** Fecha o painel e descarta a lista; o heartbeat continua normal. */
  fecharPresenca(): void {
    this.presencaAtiva.set(false);
    this.presencaEmCarga = false;
    this.presencas.set([]);
    this.carregandoPresenca.set(false);
    this.erroPresenca.set('');
  }

  /** Lista de conectados (admin). `silencioso` mantém a lista anterior em caso
   *  de erro no polling, sem piscar mensagem para quem está vendo o painel. */
  carregarPresenca(silencioso = false): void {
    if (!this.auth.isAdmin() || this.presencaEmCarga) return;
    this.presencaEmCarga = true;
    this.carregandoPresenca.set(true);
    if (!silencioso) this.erroPresenca.set('');

    const sala = this.sala();
    this.http.get<ChatPresencaLista>(`${this.baseUrl}/presenca`, { params: { sala } }).subscribe({
      next: (res) => {
        // Resposta antiga não pode sobrescrever a lista de outra linha.
        if (sala === this.sala()) this.presencas.set(res?.aConectados ?? []);
        this.presencaEmCarga = false;
        this.carregandoPresenca.set(false);
      },
      error: () => {
        this.presencaEmCarga = false;
        this.carregandoPresenca.set(false);
        if (!silencioso) this.erroPresenca.set('Não foi possível carregar os usuários conectados.');
      },
    });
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
    if (this.presencaAtiva()) this.carregarPresenca(true);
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
          : this.mensagemErro(err, 'Não foi possível apagar a mensagem. Tente novamente.'));
        this.apagando.set(false);
      },
    });
  }

  /** Moderação (admin): desfaz a exclusão e devolve o texto original. */
  restaurar(id: number): void {
    if (!id || this.restaurando()) return;
    this.restaurando.set(true);
    this.erro.set('');
    this.http.post<ChatMensagem>(`${this.baseUrl}/${id}/restaurar`, null).subscribe({
      next: (m) => {
        this.adicionar([m]);
        this.restaurando.set(false);
      },
      error: (err: HttpErrorResponse) => {
        this.erro.set(err.status === 401 || err.status === 403
          ? 'Sua conta não tem permissão para restaurar mensagens.'
          : this.mensagemErro(err, 'Não foi possível restaurar a mensagem. Tente novamente.'));
        this.restaurando.set(false);
      },
    });
  }

  /** Moderação (admin): busca o texto original de uma mensagem apagada para
   *  o popup. O histórico público continua mostrando a frase de moderação. */
  verOriginal(id: number): void {
    if (!id) return;
    const versao = ++this.originalVersao;
    this.original.set(null);
    this.erroOriginal.set('');
    this.carregandoOriginal.set(true);
    this.http.get<ChatMensagemOriginal>(`${this.baseUrl}/${id}/original`).subscribe({
      next: (res) => {
        if (versao !== this.originalVersao) return;
        this.original.set(res ?? null);
        this.carregandoOriginal.set(false);
      },
      error: (err: HttpErrorResponse) => {
        if (versao !== this.originalVersao) return;
        this.erroOriginal.set(err.status === 401 || err.status === 403
          ? 'Somente administradores podem ver a mensagem apagada.'
          : this.mensagemErro(err, 'Não foi possível carregar a mensagem original.'));
        this.carregandoOriginal.set(false);
      },
    });
  }

  /** Fecha o popup e invalida a resposta que ainda estiver em voo. */
  fecharOriginal(): void {
    this.originalVersao++;
    this.original.set(null);
    this.erroOriginal.set('');
    this.carregandoOriginal.set(false);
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

  /**
   * Busca o histórico da sala. Com `detectarLimpeza`, uma lista vazia vinda
   * do servidor (enquanto ainda mostramos mensagens) significa que um admin
   * limpou o chat — dispara a mesma animação que o antigo evento SSE.
   */
  private carregarHistorico(detectarLimpeza = false): void {
    const sala = this.sala();
    this.http.get<ChatHistorico>(this.baseUrl,
      { params: { limite: '100', sala } }).subscribe({
      next: (res) => {
        // Requisição antiga pode voltar depois da troca de sala.
        if (sala !== this.sala()) return;
        const lista = res?.aMensagens ?? [];
        this.adicionar(lista);
        // O "Limpar" apaga a sala inteira, inclusive as mensagens de admin.
        // Abaixo de 100 itens o servidor devolve o histórico completo: qualquer
        // mensagem local ausente foi removida pela limpeza. Com exatamente 100
        // pode ser apenas corte da paginação e não decide.
        const idsNoServidor = new Set(lista.map(m => m.aId));
        const sumiuMensagem = this.mensagens().some(m => !idsNoServidor.has(m.aId));
        if (detectarLimpeza && this.faseLimpeza() === 'normal' && this.mensagens().length > 0
          && (lista.length === 0 || (lista.length < 100 && sumiuMensagem))) {
          this.aplicarLimpeza(Date.now());
        }
      },
      error: () => { },
    });
  }

  /** Inicia o polling curto da sala atual (substitui o antigo SSE). */
  private conectar(): void {
    this.conectado.set(true);
    this.pollTick = 0;
    this.pollTimer = setInterval(() => this.sincronizar(), ChatService.POLL_MS);
  }

  private sincronizar(): void {
    this.carregarHistorico(true);
    this.pollTick++;
    // Heartbeat de presença a cada ~15s (6 ticks). O servidor mantém a conta
    // na lista por 45s, então duas batidas perdidas ainda não a removem.
    if (this.pollTick % 6 === 0) this.registrarPresenca();
    // Painel de conectados aberto: atualiza junto do polling, por sala.
    if (this.presencaAtiva()) this.carregarPresenca(true);
    // A cada ~30s: status de banimento (a conta pode ter sido banida) e, para
    // admin, a lista de banidos. Sem SSE, ninguém avisa "na hora".
    if (this.pollTick % 12 === 0) {
      this.carregarStatus(true);
      if (this.auth.isAdmin()) this.carregarBanimentos(true);
    }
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
      // Depois de uma limpeza, ignorar mensagens salvas antes dela — inclusive
      // as dos administradores, que também são apagadas pelo "Limpar".
      if (m?.aId && m.aCriadoEm > this.limpoEm) porId.set(m.aId, m);
    }
    const todas = [...porId.values()].sort((a, b) => a.aId - b.aId);
    this.mensagens.set(todas.slice(-LIMITE_LOCAL));
  }
}
