import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthModalService } from '../../../../core/services/auth-modal.service';

@Component({
  selector: 'app-registration',
  imports: [RouterLink],
  templateUrl: './registration.html',
  styleUrl: './registration.css',
})
export class Registration {

  constructor(readonly authModal: AuthModalService) {}

  criarConta(): void {
    void this.authModal.abrir('register');
  }
}
