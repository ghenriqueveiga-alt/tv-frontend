import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthModalService } from '../../../../core/services/auth-modal.service';

@Component({
  selector: 'app-login',
  imports: [RouterLink],
  templateUrl: './login.html',
  styleUrl: './login.css',
})
export class Login {

  constructor(readonly authModal: AuthModalService) {}

  entrar(): void {
    void this.authModal.abrir('login');
  }
}
