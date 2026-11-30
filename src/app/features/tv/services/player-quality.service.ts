import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../environments/environment';
import { AuthService } from '../../../core/services/auth.service';

export type PlayerQualityCode = 'baixo' | 'medio' | 'alto';

export interface PlayerQualityConfig {
  aCodigo: PlayerQualityCode;
  /** nulos = arquivo original (HD). */
  aAltura: number | null;
  aBitrate: number | null;
}

const PADRAO: PlayerQualityConfig = { aCodigo: 'alto', aAltura: null, aBitrate: null };
const CODIGOS: PlayerQualityCode[] = ['baixo', 'medio', 'alto'];

/**
 * Qualidade global do player. Leitura e SSE são públicos; a escrita é
 * admin-only no backend. `versao` muda sempre que a configuração chega, para
 * os players remontarem a URL do vídeo em tempo real.
 */
@Injectable({ providedIn: 'root' })
export class PlayerQualityService implements OnDestroy {

  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly baseUrl = environment.API_URL + '/api/v1/player-quality';

  readonly config = signal<PlayerQualityConfig>(PADRAO);
  readonly versao = signal(0);
  readonly erro = signal('');

  private es: EventSource | null = null;
  private iniciado = false;
  private primeiraAbertura = true;

  iniciar(): void {
    if (this.iniciado || typeof EventSource === 'undefined') return;
    this.iniciado = true;
    this.carregar();
    this.conectar();
  }

  ngOnDestroy(): void {
    this.es?.close();
    this.es = null;
  }

  /** Chamado só pelo seletor administrativo; o backend volta a validar o role. */
  alterar(codigo: string): void {
    if (!this.auth.isAdmin() || !CODIGOS.includes(codigo as PlayerQualityCode)) return;

    this.erro.set('');
    this.http.put<PlayerQualityConfig>(this.baseUrl, { aCodigo: codigo }).subscribe({
      next: (res) => this.aplicar(res),
      error: () => this.erro.set('Não foi possível alterar a qualidade do vídeo.'),
    });
  }

  private carregar(): void {
    this.http.get<PlayerQualityConfig>(this.baseUrl).subscribe({
      next: (res) => this.aplicar(res),
      error: () => { },
    });
  }

  private conectar(): void {
    this.es = new EventSource(`${this.baseUrl}/events`);
    this.es.onopen = () => {
      // Reconexão pode ter perdido uma mudança: o GET é barato e idempotente.
      if (!this.primeiraAbertura) this.carregar();
      this.primeiraAbertura = false;
    };
    this.es.addEventListener('qualidade', (ev) => {
      try {
        const config = JSON.parse((ev as MessageEvent<string>).data) as PlayerQualityConfig;
        this.aplicar(config);
      } catch { /* evento malformado: ignora */ }
    });
  }

  private aplicar(config: PlayerQualityConfig | null | undefined): void {
    if (!config || !CODIGOS.includes(config.aCodigo)) return;

    const atual = this.config();
    if (atual.aCodigo === config.aCodigo
      && atual.aAltura === config.aAltura
      && atual.aBitrate === config.aBitrate) return;

    this.config.set({
      aCodigo: config.aCodigo,
      aAltura: config.aAltura ?? null,
      aBitrate: config.aBitrate ?? null,
    });
    this.versao.update(v => v + 1);
  }
}
