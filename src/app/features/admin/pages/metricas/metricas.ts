import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { HttpClient, HttpParams } from '@angular/common/http';
import { environment } from '../../../../../environments/environment';

interface EstadoOutput {
  aEstado: string;
  aEspectadores: number;
}

interface BlocoOutput {
  aBlocoId: number;
  aProgramaNome: string | null;
  aEspectadores: number;
}

interface PontoOutput {
  aBucket: string;
  aEspectadores: number;
}

interface AudienciaOutput {
  aEspectadoresAgora: number;
  aPorEstado: EstadoOutput[];
  aPorBloco: BlocoOutput[];
  aSerie: PontoOutput[];
}

export interface PropagandaRow {
  aPropagandaId: number;
  aNome: string;
  aImpressoes: number;
  aConclusoes: number;
  aQ25: number;
  aQ50: number;
  aQ75: number;
  aTaxaConclusao: number;
}

interface RelatorioOutput {
  aPropagandas: PropagandaRow[];
}

interface Barra {
  rotulo: string;
  valor: number;
}

/**
 * Painel de métricas: quem está no ar agora (audiência em tempo real) e o
 * relatório de propaganda do período (impressões, quartis, conclusões).
 * Recarrega sozinho a cada 30 s.
 */
@Component({
  selector: 'app-metricas',
  imports: [RouterLink],
  templateUrl: './metricas.html',
  styleUrl: './metricas.css',
})
export class Metricas implements OnInit, OnDestroy {

  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.API_URL + '/api/v1/metrica';
  private timer: any;

  readonly audiencia = signal<AudienciaOutput | null>(null);
  readonly relatorio = signal<PropagandaRow[]>([]);
  readonly minutos = signal(1440);
  readonly dias = signal(30);
  readonly carregando = signal(false);
  readonly erro = signal<string | null>(null);
  readonly atualizadoEm = signal<string | null>(null);

  readonly janelas = [
    { valor: 60, rotulo: '1 h' },
    { valor: 360, rotulo: '6 h' },
    { valor: 1440, rotulo: '24 h' },
  ];

  readonly periodos = [
    { valor: 7, rotulo: '7 dias' },
    { valor: 30, rotulo: '30 dias' },
    { valor: 90, rotulo: '90 dias' },
  ];

  /** Chips por estado do player, na ordem fixa (mesmo sem batimento). */
  readonly estados = computed(() => {
    const a = this.audiencia();
    const por = new Map((a?.aPorEstado ?? []).map(e => [e.aEstado, e.aEspectadores]));
    return [
      { estado: 'conteudo', rotulo: 'Conteúdo', total: por.get('conteudo') ?? 0 },
      { estado: 'slate', rotulo: 'Tempo livre', total: por.get('slate') ?? 0 },
      { estado: 'propaganda', rotulo: 'Propaganda', total: por.get('propaganda') ?? 0 },
    ];
  });

  /**
   * Série agrupada em no máximo 90 barras (24 h por minuto daria 1440
   * pontinhos ilegíveis). O valor do grupo é o PICO do trecho — some
   * "sumiço" do público num minuto ruim de rede.
   */
  readonly barras = computed<Barra[]>(() => {
    const serie = this.audiencia()?.aSerie ?? [];
    if (serie.length === 0) return [];
    const maxBarras = 90;
    const tam = Math.ceil(serie.length / maxBarras);
    const agrupadas: Barra[] = [];
    for (let i = 0; i < serie.length; i += tam) {
      const fatia = serie.slice(i, i + tam);
      agrupadas.push({
        rotulo: fatia[0].aBucket,
        valor: Math.max(...fatia.map(p => p.aEspectadores)),
      });
    }
    return agrupadas;
  });

  readonly pico = computed(() => Math.max(1, ...this.barras().map(b => b.valor)));

  readonly totalRelatorio = computed(() =>
    this.relatorio().reduce((total, p) => total + p.aImpressoes, 0));

  ngOnInit(): void {
    this.carregar();
    this.timer = setInterval(() => this.carregar(), 30000);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  carregar(): void {
    this.carregando.set(true);
    this.erro.set(null);

    const audienciaParams = new HttpParams().set('minutos', this.minutos().toString());
    const relatorioParams = new HttpParams().set('dias', this.dias().toString());

    this.http.get<AudienciaOutput>(`${this.baseUrl}/audiencia`, { params: audienciaParams }).subscribe({
      next: resposta => {
        this.audiencia.set(resposta);
        this.atualizadoEm.set(new Date().toLocaleTimeString('pt-BR'));
        this.carregando.set(false);
      },
      error: () => {
        this.erro.set('Erro ao carregar a audiência.');
        this.carregando.set(false);
      },
    });

    this.http.get<RelatorioOutput>(`${this.baseUrl}/propaganda`, { params: relatorioParams }).subscribe({
      next: resposta => this.relatorio.set(resposta.aPropagandas ?? []),
      error: () => this.erro.set('Erro ao carregar o relatório de propaganda.'),
    });
  }

  trocarJanela(minutos: number): void {
    if (this.minutos() === minutos) return;
    this.minutos.set(minutos);
    this.carregar();
  }

  trocarPeriodo(dias: number): void {
    if (this.dias() === dias) return;
    this.dias.set(dias);
    this.carregar();
  }

  /** Altura da barra em % do pico (mínimo visível para o zero). */
  alturaBarra(barra: Barra): number {
    if (barra.valor <= 0) return 2;
    return Math.max(4, (barra.valor / this.pico()) * 100);
  }

  /** "2026-11-16 21:05" → "21:05" (e dia anterior quando muda). */
  horaBucket(bucket: string): string {
    return bucket.length >= 16 ? bucket.slice(11, 16) : bucket;
  }

  diaBucket(bucket: string): string {
    return bucket.length >= 10 ? bucket.slice(8, 10) + '/' + bucket.slice(5, 7) : '';
  }

  taxaPercentual(row: PropagandaRow): number {
    return Math.round(row.aTaxaConclusao * 100);
  }

  classeTaxa(row: PropagandaRow): string {
    const taxa = row.aTaxaConclusao;
    if (taxa >= 0.75) return 'bg-green-500';
    if (taxa >= 0.5) return 'bg-yellow-500';
    return 'bg-red-500';
  }
}
