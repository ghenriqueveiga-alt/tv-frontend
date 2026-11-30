import { computed, inject, Injectable, signal } from '@angular/core';
import { KeycloakService } from './keycloak.service';

export interface User {
  email: string;
  name: string;
  role: 'admin' | 'user';
}

/**
 * Fachada de autenticacao apoiada no Keycloak. Mantem a mesma API dos
 * guards/componentes (user, isAuthenticated, isAdmin, login, logout);
 * login/registro redirecionam para o Keycloak (hosted pages).
 */
@Injectable({ providedIn: 'root' })
export class AuthService {
  private kc = inject(KeycloakService);

  readonly user = signal<User | null>(null);
  readonly isAuthenticated = computed(() => this.user() !== null);
  readonly isAdmin = computed(() => this.user()?.role === 'admin');

  /** Chamado no bootstrap (provideAppInitializer) antes do app renderizar. */
  async init(): Promise<void> {
    const authenticated = await this.kc.init();
    if (authenticated) {
      this.syncUser();
    }
  }

  /** Redireciona para a pagina de login do Keycloak. */
  login(returnUrl?: string): void {
    this.kc.login(returnUrl);
  }

  /** Redireciona para o registro no Keycloak. */
  register(returnUrl?: string): void {
    this.kc.register(returnUrl);
  }

  /** URLs diretas do Keycloak para usar em links <a href> (sem depender de click JS). */
  loginUrl(returnUrl?: string): Promise<string> {
    return this.kc.loginUrl(returnUrl);
  }

  registerUrl(returnUrl?: string): Promise<string> {
    return this.kc.registerUrl(returnUrl);
  }

  /** URLs usadas pelo modal: o retorno vai para o iframe, nao para a pagina. */
  loginModalUrl(): Promise<string> {
    return this.kc.loginModalUrl();
  }

  registerModalUrl(): Promise<string> {
    return this.kc.registerModalUrl();
  }

  /** Troca o code recebido pelo iframe pelo token e atualiza o usuario. */
  async concluirModal(callbackUrl: string): Promise<boolean> {
    const autenticado = await this.kc.processCallback(callbackUrl);
    if (autenticado) this.syncUser();
    return autenticado;
  }

  logout(returnUrl?: string): void {
    this.user.set(null);
    this.kc.logout(returnUrl);
  }

  private syncUser(): void {
    const parsed = this.kc.tokenParsed;
    if (!parsed) return;

    const realmAccess = parsed['realm_access'] as { roles?: string[] } | undefined;
    const roles = realmAccess?.roles ?? [];

    this.user.set({
      email: (parsed['email'] as string) ?? (parsed['preferred_username'] as string) ?? '',
      name: (parsed['name'] as string) ?? (parsed['preferred_username'] as string) ?? '',
      role: roles.includes('admin') ? 'admin' : 'user',
    });
  }
}
