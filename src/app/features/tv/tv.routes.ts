import { Routes } from '@angular/router';
import { adminGuard } from '../../core/services/admin.guard';

export default [
  { path: '', loadComponent: () => import('./pages/programas/programas').then(m => m.Programas) },
  // Grade de programação: painel de edição (adminGuard — só role "admin").
  { path: 'grade', loadComponent: () => import('./pages/grade/grade').then(m => m.Grade), canActivate: [adminGuard] },
  { path: 'mosaico', loadComponent: () => import('./pages/mosaico/mosaico').then(m => m.Mosaico) },
  // Rotas por episódio/linha: abrem a MESMA tela do ao-vivo, mas com a linha
  // vermelha escolhida já ativa (slot/dia/página).
  { path: 'ao-vivo/pagina/:pagina', loadComponent: () => import('./pages/player-ao-vivo/player-ao-vivo').then(m => m.PlayerAoVivo) },
  { path: 'ao-vivo/linha/:id', loadComponent: () => import('./pages/player-ao-vivo/player-ao-vivo').then(m => m.PlayerAoVivo) },
  { path: 'ao-vivo', loadComponent: () => import('./pages/player-ao-vivo/player-ao-vivo').then(m => m.PlayerAoVivo) },
  { path: 'tempo-livre', loadComponent: () => import('./pages/tempo-livre/tempo-livre').then(m => m.TempoLivre) },
  { path: 'propagandas', loadComponent: () => import('./pages/propagandas/propagandas').then(m => m.Propagandas) },
] satisfies Routes;
