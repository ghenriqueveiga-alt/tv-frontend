import { Component, HostListener, ElementRef } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../../services/auth.service';
import { AuthModalService } from '../../../services/auth-modal.service';

@Component({
  selector: 'app-account-icon',
  imports: [RouterLink],
  templateUrl: './account-icon.html',
  styleUrl: './account-icon.css',
})
export class AccountIcon {
  isOpen = false;

  constructor(private el: ElementRef, readonly auth: AuthService, readonly authModal: AuthModalService) {}

  @HostListener('document:click', ['$event'])
  onDocClick(event: MouseEvent): void {
    if (!this.el.nativeElement.contains(event.target)) {
      this.isOpen = false;
    }
  }

  toggle(): void { this.isOpen = !this.isOpen; }
  close(): void { this.isOpen = false; }
}
