import { Injectable } from '@angular/core';
import Keycloak from 'keycloak-js';
import { environment } from '../../../environments/environment';

/**
 * O keycloak-js usa crypto.randomUUID() para gerar state/nonce de toda url de
 * login. Esse metodo so existe em contexto seguro; a LAN e servida em
 * http://192.168.x.x e nao e secure context. crypto.getRandomValues, porem,
 * funciona em qualquer contexto — usamos ele para completar o UUID v4.
 */
function garantirRandomUuid(): void {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.randomUUID === 'function'
      || typeof cryptoObj.getRandomValues !== 'function') return;

  Object.defineProperty(cryptoObj, 'randomUUID', {
    configurable: true,
    value: (): string => {
      const bytes = new Uint8Array(16);
      cryptoObj.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40; // versao 4
      bytes[8] = (bytes[8] & 0x3f) | 0x80; // variante RFC 4122
      const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
}

/**
 * Wrapper minimo do keycloak-js. O init e chamado uma vez via
 * provideAppInitializer (app.config) antes do bootstrap; as paginas usam
 * AuthService, que delega para este servico.
 */
@Injectable({ providedIn: 'root' })
export class KeycloakService {

  private kc: Keycloak | null = null;

  private ensure(): Keycloak {
    garantirRandomUuid();
    if (!this.kc) {
      const url = environment.keycloak.url || `${location.origin}/auth`;
      this.kc = new Keycloak({
        url,
        realm: environment.keycloak.realm,
        clientId: environment.keycloak.clientId,
      });
    }
    return this.kc;
  }

  /** check-sso via iframe silencioso: nao redireciona o usuario se nao houver sessao.
   *  responseMode=query evita o retorno em fragmento (#), que alguns navegadores
   *  moveis (Tor Android) perdem ao voltar do provedor de identidade.
   *
   *  PKCE S256 usa crypto.subtle, que so existe em contexto seguro. A LAN e
   *  servida em http://192.168.x.x (nao e secure context): sem o desligamento
   *  abaixo, createLoginUrl() nao gera a URL de Entrar/Criar conta. No onion
   *  (https) e no localhost, o PKCE continua ligado. */
  async init(): Promise<boolean> {
    try {
      return await this.ensure().init(this.initOptions());
    } catch (erro) {
      console.error('[kc]init falhou', erro);
      return false;
    }
  }

  private initOptions() {
    return {
      onLoad: 'check-sso' as const,
      silentCheckSsoRedirectUri: `${location.origin}/silent-check-sso.html`,
      checkLoginIframe: false,
      responseMode: 'query' as const,
      pkceMethod: window.isSecureContext ? ('S256' as const) : (false as const),
    };
  }

  private redirectUri(returnUrl?: string): string {
    return returnUrl ? new URL(returnUrl, location.origin).href : location.origin;
  }

  /** O retorno do login/cadastro acontece dentro do iframe do modal. */
  private callbackRedirectUri(): string {
    return `${location.origin}/auth-callback.html`;
  }

  async loginModalUrl(): Promise<string> {
    return this.ensure().createLoginUrl({ redirectUri: this.callbackRedirectUri() });
  }

  async registerModalUrl(): Promise<string> {
    return this.ensure().createRegisterUrl({ redirectUri: this.callbackRedirectUri() });
  }

  /**
   * A instancia inicial ja foi inicializada; o callback chega por postMessage
   * do iframe. Criamos uma nova instancia (o keycloak-js so permite um init por
   * instancia), apontamos a URL da janela para o callback o tempo necessario
   * para ele trocar o codigo pelo token e depois restauramos a URL original.
   */
  async processCallback(callbackUrl: string): Promise<boolean> {
    const destino = new URL(callbackUrl, location.origin);
    if (destino.origin !== location.origin) return false;

    const urlAtual = location.href;
    const config = {
      url: environment.keycloak.url || `${location.origin}/auth`,
      realm: environment.keycloak.realm,
      clientId: environment.keycloak.clientId,
    };

    try {
      history.replaceState(history.state, '', destino.href);
      const nova = new Keycloak(config);
      const autenticado = await nova.init(this.initOptions());
      if (autenticado) this.kc = nova;
      return autenticado;
    } finally {
      history.replaceState(history.state, '', urlAtual);
    }
  }

  login(returnUrl?: string): void {
    this.ensure().login({ redirectUri: this.redirectUri(returnUrl) });
  }

  register(returnUrl?: string): void {
    this.ensure().register({ redirectUri: this.redirectUri(returnUrl) });
  }

  /** URL pronta para um <a href>: navega mesmo se o JS de click falhar. */
  async loginUrl(returnUrl?: string): Promise<string> {
    return this.ensure().createLoginUrl({ redirectUri: this.redirectUri(returnUrl) });
  }

  async registerUrl(returnUrl?: string): Promise<string> {
    return this.ensure().createRegisterUrl({ redirectUri: this.redirectUri(returnUrl) });
  }

  logout(returnUrl?: string): void {
    this.ensure().logout({ redirectUri: this.redirectUri(returnUrl) });
  }

  get authenticated(): boolean {
    return this.kc?.authenticated === true;
  }

  get token(): string | undefined {
    return this.kc?.token;
  }

  get tokenParsed(): Record<string, unknown> | undefined {
    return this.kc?.tokenParsed;
  }

  updateToken(minValidity = 30): Promise<boolean> {
    return this.kc ? this.kc.updateToken(minValidity) : Promise.resolve(false);
  }
}
