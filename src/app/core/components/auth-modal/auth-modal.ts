import { Component, effect, ElementRef, inject, OnDestroy, viewChild } from '@angular/core';
import { AuthModalService } from '../../services/auth-modal.service';

@Component({
  selector: 'app-auth-modal',
  templateUrl: './auth-modal.html',
  styleUrl: './auth-modal.css',
})
export class AuthModal implements OnDestroy {

  readonly modal = inject(AuthModalService);

  private readonly quadro = viewChild<ElementRef<HTMLIFrameElement>>('quadro');
  private verificador: ReturnType<typeof setInterval> | undefined;

  constructor() {
    // O Keycloak navega dentro do iframe (login -> cadastro -> esqueci senha)
    // e o evento load nem sempre chega ao Angular no documento novo. Enquanto
    // o modal esta aberto, garantimos que a classe do tema compacto esteja
    // presente — sem ela o cadastro volta a rolar dentro do quadro.
    effect(() => {
      const aberto = this.modal.estado();
      if (this.verificador) {
        clearInterval(this.verificador);
        this.verificador = undefined;
      }
      if (!aberto) return;
      this.marcarQuadro();
      this.verificador = setInterval(() => this.marcarQuadro(), 300);
    });
  }

  ngOnDestroy(): void {
    if (this.verificador) clearInterval(this.verificador);
  }

  /** Chamado também no load do iframe (primeira abertura). */
  prepararQuadro(): void {
    this.marcarQuadro();
  }

  private marcarQuadro(): void {
    const documento = this.quadro()?.nativeElement.contentDocument;
    documento?.documentElement.classList.add('hvs-modal');
  }
}
