import { Component, computed, effect, inject, input, OnInit, signal, viewChild, ElementRef } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { AuthService } from '../../../../core/services/auth.service';
import { AuthModalMode, AuthModalService } from '../../../../core/services/auth-modal.service';
import { APELIDO_MAX, CHAT_SALA_GERAL, ChatMensagem, ChatPresenca, ChatService } from '../../services/chat.service';
import { Usuario, UsuarioService } from '../../../../core/services/usuario.service';

@Component({
  selector: 'app-tv-chat',
  imports: [FormsModule],
  templateUrl: './chat.html',
  styleUrl: './chat.css',
})
export class TvChatComponent implements OnInit {

  readonly chat = inject(ChatService);
  readonly auth = inject(AuthService);
  readonly authModal = inject(AuthModalService);
  private readonly usuarioService = inject(UsuarioService);

  private readonly router = inject(Router);

  /** Sala deste chat: uma por linha vermelha; padrão é o ao-vivo comum. */
  readonly sala = input<string>(CHAT_SALA_GERAL);
  readonly titulo = input<string>('CHAT AO VIVO');

  readonly rascunho = signal('');

  readonly apelidoMax = APELIDO_MAX;
  readonly editandoApelido = signal(false);
  readonly novoApelido = signal('');

  /** Painel de banimentos do admin, dentro do próprio chat. */
  readonly painelBanimentos = signal(false);
  /** Painel de usuários conectados na sala (admin). */
  readonly painelPresenca = signal(false);
  readonly buscaBanimentos = signal('');
  readonly contasBanimento = signal<Usuario[]>([]);
  readonly carregandoContas = signal(false);
  readonly erroContas = signal('');
  readonly nomeNoChat = computed(() => this.chat.apelido() || this.auth.user()?.name || '');

  private readonly lista = viewChild<ElementRef<HTMLElement>>('lista');
  private readonly apelidoInput = viewChild<ElementRef<HTMLInputElement>>('apelidoInput');

  constructor() {
    // A rota pode trocar de linha sem recriar o componente: reconecta o SSE
    // e troca o histórico sempre que a sala (ou o título) muda.
    effect(() => this.chat.iniciar(this.sala()));

    // Mantém o scroll no fim quando chega mensagem nova.
    effect(() => {
      this.chat.mensagens().length;
      queueMicrotask(() => {
        const el = this.lista()?.nativeElement;
        if (el) el.scrollTop = el.scrollHeight;
      });
    });

    // Login pelo modal também troca o usuário sem recriar o componente.
    effect(() => {
      if (this.auth.isAuthenticated()) {
        this.chat.carregarApelido();
        this.chat.carregarStatus();
        this.chat.registrarPresenca();
      } else {
        this.chat.limparApelido();
        this.chat.limparStatus();
        this.painelPresenca.set(false);
        this.chat.fecharPresenca();
      }
    });
  }

  ngOnInit(): void {
    this.chat.iniciar(this.sala());
  }

  abrirAuth(modo: AuthModalMode): void {
    void this.authModal.abrir(modo);
  }

  enviar(): void {
    const texto = this.rascunho().trim();
    if (!texto || !this.auth.isAuthenticated()) return;
    this.chat.enviar(texto);
    this.rascunho.set('');
  }

  /** Botão de moderação: aparece só para admin, em mensagem não apagada e que
   *  não seja de outro administrador (mensagens de admin são permanentes). */
  apagar(mensagem: ChatMensagem): void {
    if (!this.auth.isAdmin() || mensagem.aApagada || mensagem.aAutorAdmin) return;
    this.chat.apagar(mensagem.aId);
  }

  /** Botão “desfazer”: devolve o texto original de uma mensagem apagada. */
  restaurar(mensagem: ChatMensagem): void {
    if (!this.auth.isAdmin() || !mensagem.aApagada) return;
    this.chat.restaurar(mensagem.aId);
  }

  /** Botão “ver original”: abre o popup do admin sem restaurar a mensagem. */
  verOriginal(mensagem: ChatMensagem): void {
    if (!this.auth.isAdmin() || !mensagem.aApagada) return;
    this.chat.verOriginal(mensagem.aId);
  }

  fecharOriginal(): void {
    this.chat.fecharOriginal();
  }

  /** Botão à esquerda do nome: alterna banimento da conta que escreveu. */
  alternarBanimentoMensagem(mensagem: ChatMensagem): void {
    if (!this.auth.isAdmin() || mensagem.aAutorAdmin
        || mensagem.aBanido === null || mensagem.aBanido === undefined) return;
    if (mensagem.aBanido) this.chat.desbanirPorMensagem(mensagem.aId);
    else this.chat.banirPorMensagem(mensagem.aId);
  }

  /** Limpa o chat inteiro; o SSE esvazia a lista dos demais espectadores. */
  limpar(): void {
    if (!this.auth.isAdmin()) return;
    this.chat.limpar();
  }

  abrirBanimentos(): void {
    if (!this.auth.isAdmin()) return;
    this.fecharPresenca();
    this.painelBanimentos.set(true);
    this.chat.carregarBanimentos();
    this.buscarContas();
  }

  fecharBanimentos(): void {
    this.painelBanimentos.set(false);
    this.erroContas.set('');
  }

  /** Painel de conectados: lista viva da sala, atualizada pelo polling. */
  abrirPresenca(): void {
    if (!this.auth.isAdmin()) return;
    this.fecharBanimentos();
    this.painelPresenca.set(true);
    this.chat.abrirPresenca();
  }

  fecharPresenca(): void {
    this.painelPresenca.set(false);
    this.chat.fecharPresenca();
  }

  /** Banir/desbanir direto pela lista de conectados (admins não são banidos). */
  alternarBanimentoPresenca(presenca: ChatPresenca): void {
    if (!this.auth.isAdmin() || presenca.aAdmin || !presenca.aUsuarioUuid) return;
    if (this.chat.banindoUuid()) return;
    if (this.estaBanido(presenca.aUsuarioUuid)) this.chat.desbanir(presenca.aUsuarioUuid);
    else this.chat.banir(presenca.aUsuarioUuid);
  }

  /** Busca contas no Keycloak para permitir banir também quem nunca escreveu. */
  buscarContas(): void {
    this.carregandoContas.set(true);
    this.erroContas.set('');
    const termo = this.buscaBanimentos().trim();

    this.usuarioService.listAll({
      search: termo || undefined,
      size: 100,
      sort: 'login',
      direction: 'asc',
    }).subscribe({
      next: (resultado) => {
        this.contasBanimento.set(resultado?.usuarios ?? []);
        this.carregandoContas.set(false);
      },
      error: () => {
        this.contasBanimento.set([]);
        this.erroContas.set('Nenhuma conta encontrada. Tente outro nome ou login.');
        this.carregandoContas.set(false);
      },
    });
  }

  estaBanido(uuid: string): boolean {
    return this.chat.banimentos().some((b) => b.aUsuarioUuid === uuid);
  }

  /** Contas admin não podem ser banidas do chat, então não exibem a ação. */
  podeBanirConta(conta: Usuario): boolean {
    return String(conta?.role ?? '').toLowerCase() !== 'admin';
  }

  alternarBanimento(conta: Usuario): void {
    if (!conta?.uuid || !this.podeBanirConta(conta) || this.chat.banindoUuid()) return;
    if (this.estaBanido(conta.uuid)) this.chat.desbanir(conta.uuid);
    else this.chat.banir(conta.uuid);
  }

  alternarEdicaoApelido(): void {
    if (!this.auth.isAuthenticated()) return;
    if (this.editandoApelido()) {
      this.cancelarEdicaoApelido();
      return;
    }
    this.novoApelido.set(this.nomeNoChat());
    this.editandoApelido.set(true);
    queueMicrotask(() => this.apelidoInput()?.nativeElement.focus());
  }

  cancelarEdicaoApelido(): void {
    this.editandoApelido.set(false);
    this.novoApelido.set('');
  }

  salvarApelido(): void {
    const nome = this.novoApelido().trim();
    if (!nome || this.chat.salvandoApelido()) return;
    this.chat.alterarApelido(nome, () => this.cancelarEdicaoApelido());
  }

  /** Volta a usar o nome da conta (remove o apelido salvo). */
  restaurarApelido(): void {
    if (this.chat.salvandoApelido()) return;
    this.chat.alterarApelido('', () => this.cancelarEdicaoApelido());
  }

  sair(): void {
    this.auth.logout(this.router.url);
  }

  hora(milis: number): string {
    try {
      return new Date(milis).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  /** Cores fixas de apelido, como no chat da Twitch: o mesmo nome recebe
   *  sempre a mesma cor. Mensagens de admin não usam esta paleta. */
  private static readonly CORES_USUARIO = [
    '#ff7b72', '#79c0ff', '#d2a8ff', '#7ee787',
    '#ffa657', '#f778ba', '#a5d6ff', '#ffd33d',
  ];

  corUsuario(nome: string): string {
    const texto = (nome ?? '').trim().toLowerCase();
    if (!texto) return TvChatComponent.CORES_USUARIO[0];

    let hash = 0;
    for (let i = 0; i < texto.length; i++) {
      hash = (hash * 31 + texto.charCodeAt(i)) >>> 0;
    }
    return TvChatComponent.CORES_USUARIO[hash % TvChatComponent.CORES_USUARIO.length];
  }
}
