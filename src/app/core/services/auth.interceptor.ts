import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { from, switchMap } from 'rxjs';
import { KeycloakService } from './keycloak.service';

/**
 * Anexa o Bearer token do Keycloak em toda chamada de API. Antes de montar a
 * requisicao, tenta atualizar o token (updateToken(30)) para nao enviar token
 * expirado.
 */
export const authInterceptor: HttpInterceptorFn = (req, next) => {

  const kc = inject(KeycloakService);

  if (!kc.token) {
    return next(req);
  }

  return from(kc.updateToken(30)).pipe(
    switchMap(() => {
      const token = kc.token;
      if (!token) {
        return next(req);
      }
      return next(req.clone({
        setHeaders: { Authorization: `Bearer ${token}` },
      }));
    })
  );
};
