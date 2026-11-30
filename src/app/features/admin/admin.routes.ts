import { Routes } from '@angular/router';
import { adminGuard } from '../../core/services/admin.guard';

export default [
  {
    path: '',
    canActivate: [adminGuard],
    loadComponent: () => import('./pages/product-list/product-list').then(m => m.ProductList),
  },
  {
    path: 'categories',
    canActivate: [adminGuard],
    loadComponent: () => import('./pages/category-registration/category-registration').then(m => m.CategoryRegistration),
  },
  {
    path: 'anuncios',
    canActivate: [adminGuard],
    loadComponent: () => import('./pages/anuncio-list/anuncio-list').then(m => m.AnuncioList),
  },
  {
    path: 'usuarios',
    canActivate: [adminGuard],
    loadComponent: () => import('./pages/usuario-list/usuario-list').then(m => m.UsuarioList),
  },
  {
    path: 'metricas',
    canActivate: [adminGuard],
    loadComponent: () => import('./pages/metricas/metricas').then(m => m.Metricas),
  },
] as Routes;
