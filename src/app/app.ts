import { Component, inject } from '@angular/core';
import { RouterOutlet, Router, NavigationEnd } from '@angular/router';
import { Header } from './core/components/header/header';
import { Footer } from './core/components/footer/footer';
import { CartDrawer } from './core/components/sidebar/cart/cart';
import { AuthModal } from './core/components/auth-modal/auth-modal';
import { AuthModalService } from './core/services/auth-modal.service';
import { FavoritesService } from './core/services/favorites.service';
import { filter, map } from 'rxjs';
import { toSignal } from '@angular/core/rxjs-interop';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, Header, Footer, CartDrawer, AuthModal],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App {
  private router = inject(Router);

  private static isTvUrl(url: string): boolean {
    return url.startsWith('/tv');
  }

  isTvRoute = toSignal(
    this.router.events.pipe(
      filter(e => e instanceof NavigationEnd),
      map((e: NavigationEnd) => App.isTvUrl(e.urlAfterRedirects))
    ),
    { initialValue: App.isTvUrl(this.router.url) }
  );

  /** Todas as rotas /tv escondem o header... exceto a grade, que passa a
   *  mostrá-lo por completo (logo, menu, busca, conta, favoritos, carrinho). */
  showHeader = toSignal(
    this.router.events.pipe(
      filter(e => e instanceof NavigationEnd),
      map((e: NavigationEnd) => App.headerUrl(e.urlAfterRedirects))
    ),
    { initialValue: App.headerUrl(this.router.url) }
  );

  private static headerUrl(url: string): boolean {
    return !App.isTvUrl(url) || url.startsWith('/tv/grade');
  }

  constructor(readonly fav: FavoritesService, readonly authModal: AuthModalService) {}
}
