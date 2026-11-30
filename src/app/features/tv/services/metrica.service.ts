import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../environments/environment';

/** Estado do player no momento do batimento de audiência. */
export type MetricaEstado = 'conteudo' | 'slate' | 'propaganda';

/** Evento de exibição de propaganda: início, quartil da duração ou fim. */
export type PropagandaEvento = 'inicio' | 'q25' | 'q50' | 'q75' | 'conclusao';

/** Contexto do batimento: onde o player está no ar. */
export interface HeartbeatContext {
  blocoId: number | null;
  programaId: number | null;
  pagina: number;
  estado: MetricaEstado;
}

/**
 * Métricas de audiência e de propaganda.
 *
 * <p>O player manda um batimento a cada ~30 s por aba no ar (a aba oculta não
 * conta: `document.hidden` zera o envio) e registra o que acontece com cada
 * propaganda da fila do intervalo. Os eventos são deduplicados por exibição
 * (`chave` = peça + intervalo): F5 no meio do anúncio não duplica quartis, e
 * a mesma peça rodando em outro intervalo conta de novo.</p>
 *
 * <p>Os POSTs são públicos no backend — quem assiste não tem conta.</p>
 */
@Injectable({ providedIn: 'root' })
export class MetricaService {

  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.API_URL + '/api/v1/metrica';

  /** Identificador do espectador: uma aba = uma sessão. */
  readonly sessaoId: string;

  /** Exibição corrente e eventos já enviados nela (dedup por instância). */
  private chaveAtual: string | null = null;
  private enviados = new Set<string>();

  constructor() {
    this.sessaoId = MetricaService.lerOuCriarSessao();
  }

  /** Batimento de audiência — silencioso em aba oculta ou sem sessão. */
  heartbeat(ctx: HeartbeatContext): void {
    if (document.hidden) return;

    this.http.post(`${this.baseUrl}/heartbeat`, {
      aSessaoId: this.sessaoId,
      aBlocoId: ctx.blocoId,
      aProgramaId: ctx.programaId,
      aPagina: ctx.pagina,
      aEstado: ctx.estado,
    }).subscribe({ error: () => { /* métrica nunca derruba o player */ } });
  }

  /**
   * Evento de propaganda, deduplicado por exibição. `chave` identifica a
   * instância (peça + intervalo); ao mudar, a fila de eventos da anterior é
   * descartada e os da nova começam do zero.
   */
  propagandaEvento(
    chave: string,
    evento: PropagandaEvento,
    propagandaId: number,
    blocoId: number | null,
  ): void {
    if (chave !== this.chaveAtual) {
      this.chaveAtual = chave;
      this.enviados.clear();
    }
    const marca = `${chave}|${evento}`;
    if (this.enviados.has(marca)) return;
    this.enviados.add(marca);

    this.http.post(`${this.baseUrl}/propaganda`, {
      aSessaoId: this.sessaoId,
      aPropagandaId: propagandaId,
      aBlocoId: blocoId,
      aEvento: evento,
    }).subscribe({ error: () => { /* idem */ } });
  }

  /** Fecha a exibição corrente (o slate acabou): próximos eventos recomeçam. */
  fecharPropaganda(): void {
    this.chaveAtual = null;
    this.enviados.clear();
  }

  private static lerOuCriarSessao(): string {
    const chave = 'tv-metrica-sessao';
    try {
      const salva = sessionStorage.getItem(chave);
      if (salva) return salva;
      const nova = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(chave, nova);
      return nova;
    } catch {
      // storage indisponível (modo restrito): sessão volátil desta página
      return `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }
  }
}
