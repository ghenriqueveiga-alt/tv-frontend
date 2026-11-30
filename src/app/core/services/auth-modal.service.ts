import { inject, Injectable, signal } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { AuthService } from './auth.service';

export type AuthModalMode = 'login' | 'register';

interface AuthModalState {
  modo: AuthModalMode;
  titulo: string;
  url: SafeResourceUrl;
}

/**
 * Abre login/cadastro do Keycloak dentro de um iframe no modal. O retorno do
 * provedor vai para /auth-callback.html (pagina estatica, mesma origem), que
 * avisa esta janela por postMessage; aqui o codigo e trocado pelo token.
 */
@Injectable({ providedIn: 'root' })
export class AuthModalService {

  private readonly auth = inject(AuthService);
  private readonly sanitizer = inject(DomSanitizer);

  readonly estado = signal<AuthModalState | null>(null);
  readonly erro = signal('');

  constructor() {
    window.addEventListener('message', (event: MessageEvent) => {
      if (!this.estado()) return;
      if (event.origin !== location.origin) return;
      if (event.data?.type !== 'hvs-auth-callback') return;
      void this.concluir(String(event.data.url ?? ''));
    });
  }

  async abrir(modo: AuthModalMode): Promise<void> {
    this.erro.set('');
    try {
      const url = modo === 'login'
        ? await this.auth.loginModalUrl()
        : await this.auth.registerModalUrl();

      this.estado.set({
        modo,
        titulo: modo === 'login' ? 'Entrar' : 'Criar conta',
        url: this.sanitizer.bypassSecurityTrustResourceUrl(url),
      });
    } catch (erro) {
      console.error('[auth-modal]falha ao abrir', erro);
      this.erro.set('Não foi possível abrir. Tente novamente.');
    }
  }

  fechar(): void {
    this.estado.set(null);
    this.erro.set('');
  }

  private async concluir(url: string): Promise<void> {
    try {
      const ok = await this.auth.concluirModal(url);
      if (!ok) {
        this.erro.set('Não foi possível entrar. Tente novamente.');
        return;
      }
      this.fechar();
    } catch (erro) {
      console.error('[auth-modal]falha no retorno', erro);
      this.erro.set('Não foi possível entrar. Tente novamente.');
    }
  }
}
