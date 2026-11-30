import { Component, computed, inject } from '@angular/core';
import { Router, NavigationEnd } from '@angular/router';
import { filter, map } from 'rxjs';
import { toSignal } from '@angular/core/rxjs-interop';
import { Logo } from './logo/logo';
import { Menu } from './menu/menu';
import { Searchbar } from './searchbar/searchbar';
import { AccountIcon } from './account-icon/account-icon';
import { FavoritesIcon } from './favorites-icon/favorites-icon';
import { CartIcon } from './cart-icon/cart-icon';
import { GradeThemeService, TemaGradeDerivado } from '../../services/grade-theme.service';

@Component({
  selector: 'app-header',
  imports: [Logo, Menu, Searchbar, AccountIcon, FavoritesIcon, CartIcon],
  templateUrl: './header.html',
  styleUrl: './header.css',
})
export class Header {
  private readonly router = inject(Router);
  private readonly temaSvc = inject(GradeThemeService);

  /** true quando o header está na página da grade — única rota /tv que o
   *  exibe; aí ele adota o tema salvo (botão 🎨). */
  private readonly onGrade = toSignal(
    this.router.events.pipe(
      filter((e): e is NavigationEnd => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects.startsWith('/tv/grade')),
    ),
    { initialValue: this.router.url.startsWith('/tv/grade') },
  );

  /** Cores do tema (6 base + 4 derivadas) na grade; null = loja branca. */
  readonly cores = computed<TemaGradeDerivado | null>(() =>
    this.onGrade() ? this.temaSvc.temaDerivado() : null,
  );
}
