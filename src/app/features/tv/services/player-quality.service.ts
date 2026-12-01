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
 * Qualidade global do player. Leitura é pública; a escrita é admin-only no
 * backend. `versao` muda sempre que a configuração chega, para os players
 * remontarem a URL do vídeo.
 *
 * Polling em vez de SSE: com 2+ abas do player as conexões SSE permanentes
 * esgotavam o limite de 6 conexões HTTP/1.1 por origem do navegador e as
 * páginas novas ficavam presas em "Sintonizando...". Uma mudança de
 * qualidade pode levar até 1 minuto para propagar — suficiente.
 */
@Injectable({ providedIn: 'root' })
export class PlayerQualityService implements OnDestroy {

  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly baseUrl = environment.API_URL + '/api/v1/player-quality';

  readonly config = signal<PlayerQualityConfig>(PADRAO);
  readonly versao = signal(0);
  readonly erro = signal('');

  private timer: ReturnType<typeof setInterval> | null = null;
  private iniciado = false;
  private static readonly POLL_MS = 60000;

  iniciar(): void {
    if (this.iniciado) return;
    this.iniciado = true;
    this.carregar();
    this.timer = setInterval(() => this.carregar(), PlayerQualityService.POLL_MS);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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
