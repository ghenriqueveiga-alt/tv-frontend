import { Component, computed, inject, signal, OnInit } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { UsuarioService, Usuario } from '../../../../core/services/usuario.service';

@Component({
  selector: 'app-usuario-list',
  imports: [RouterLink, FormsModule],
  templateUrl: './usuario-list.html',
  styleUrl: './usuario-list.css',
})
export class UsuarioList implements OnInit {
  private usuarioService = inject(UsuarioService);

  readonly usuarios = signal<Usuario[]>([]);
  readonly carregando = signal(false);
  readonly mensagem = signal<string | null>(null);
  readonly erro = signal<string | null>(null);
  readonly confirmandoRemocao = signal<string | null>(null);
  readonly aguardando = signal<string | null>(null);
  readonly busca = signal('');

  /** Formulário (criar ou editar). */
  readonly editandoUuid = signal<string | null>(null);
  readonly formLogin = signal('');
  readonly formSenha = signal('');
  readonly formNome = signal('');
  readonly formRole = signal<'admin' | 'user'>('user');
  readonly submitted = signal(false);

  readonly contagem = computed(() => ({
    total: this.usuarios().length,
    admins: this.usuarios().filter(u => u.role === 'admin').length,
  }));

  ngOnInit(): void {
    this.carregar();
  }

  carregar(): void {
    this.carregando.set(true);
    this.erro.set(null);

    this.usuarioService.listAll({ size: 100, sort: 'login', direction: 'asc' }).subscribe({
      next: resultado => {
        this.usuarios.set(resultado.usuarios);
        this.carregando.set(false);
      },
      error: () => {
        this.erro.set('Erro ao carregar os usuários.');
        this.carregando.set(false);
      },
    });
  }

  filtrar(): void {
    const termo = this.busca().trim();
    this.carregando.set(true);
    this.erro.set(null);

    this.usuarioService.listAll({ search: termo, size: 100, sort: 'login', direction: 'asc' }).subscribe({
      next: resultado => {
        this.usuarios.set(resultado.usuarios);
        this.carregando.set(false);
      },
      error: () => {
        this.erro.set('Erro ao buscar usuários.');
        this.carregando.set(false);
      },
    });
  }

  usuariosFiltrados = computed(() => {
    const termo = this.busca().trim().toLowerCase();
    if (!termo) return this.usuarios();
    return this.usuarios().filter(u =>
      u.login.toLowerCase().includes(termo) || u.nome.toLowerCase().includes(termo));
  });

  iniciarCriacao(): void {
    this.editandoUuid.set(null);
    this.formLogin.set('');
    this.formSenha.set('');
    this.formNome.set('');
    this.formRole.set('user');
    this.submitted.set(false);
  }

  iniciarEdicao(usuario: Usuario): void {
    this.editandoUuid.set(usuario.uuid);
    this.formLogin.set(usuario.login);
    this.formSenha.set('');
    this.formNome.set(usuario.nome);
    this.formRole.set(usuario.role === 'admin' ? 'admin' : 'user');
    this.submitted.set(false);
  }

  cancelarForm(): void {
    this.editandoUuid.set(null);
    this.submitted.set(false);
  }

  get editando(): boolean {
    return this.editandoUuid() !== null;
  }

  salvar(): void {
    this.submitted.set(true);
    this.limparAvisos();

    const login = this.formLogin().trim();
    const nome = this.formNome().trim();
    const senha = this.formSenha();
    const role = this.formRole();

    if (!login || !nome) return;
    if (!this.editando && !senha) return;

    if (this.editando) {
      const payload: Record<string, string> = { login, nome, role };
      if (senha) payload['senha'] = senha;

      this.usuarioService.update(this.editandoUuid()!, payload).subscribe({
        next: () => {
          this.mensagem.set('Usuário atualizado com sucesso.');
          this.cancelarForm();
          this.carregar();
        },
        error: err => {
          this.erro.set(this.mensagemErro(err, 'Erro ao atualizar o usuário.'));
        },
      });
    } else {
      this.usuarioService.create({ login, senha, nome, role }).subscribe({
        next: () => {
          this.mensagem.set('Usuário criado com sucesso.');
          this.cancelarForm();
          this.carregar();
        },
        error: err => {
          this.erro.set(this.mensagemErro(err, 'Erro ao criar o usuário.'));
        },
      });
    }
  }

  mudarStatus(usuario: Usuario, status: 'AT' | 'IN'): void {
    this.limparAvisos();
    this.aguardando.set(usuario.uuid);

    this.usuarioService.patch(usuario.uuid, { status }).subscribe({
      next: () => {
        this.mensagem.set(status === 'AT' ? 'Usuário ativado.' : 'Usuário desativado.');
        this.aguardando.set(null);
        this.carregar();
      },
      error: err => {
        this.erro.set(this.mensagemErro(err, 'Erro ao atualizar o status.'));
        this.aguardando.set(null);
      },
    });
  }

  pedirRemocao(usuario: Usuario): void {
    this.confirmandoRemocao.set(usuario.uuid);
  }

  cancelarRemocao(): void {
    this.confirmandoRemocao.set(null);
  }

  remover(usuario: Usuario): void {
    this.limparAvisos();
    this.confirmandoRemocao.set(null);
    this.aguardando.set(usuario.uuid);

    this.usuarioService.remove(usuario.uuid).subscribe({
      next: () => {
        this.mensagem.set('Usuário removido.');
        this.aguardando.set(null);
        this.carregar();
      },
      error: err => {
        this.erro.set(this.mensagemErro(err, 'Erro ao remover o usuário.'));
        this.aguardando.set(null);
      },
    });
  }

  rotuloStatus(usuario: Usuario): string {
    switch (usuario.statusDesc) {
      case 'Active': return 'Ativo';
      case 'Inactive': return 'Inativo';
      case 'Deleted': return 'Removido';
      default: return usuario.statusDesc ?? '-';
    }
  }

  classeStatus(usuario: Usuario): string {
    switch (usuario.statusDesc) {
      case 'Active': return 'bg-green-100 text-green-800';
      case 'Inactive': return 'bg-yellow-100 text-yellow-800';
      default: return 'bg-gray-100 text-gray-700';
    }
  }

  classeRole(role: string): string {
    return role === 'admin' ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800';
  }

  private mensagemErro(err: any, fallback: string): string {
    const erros = err?.error?.erros ?? err?.error?.errors;
    if (Array.isArray(erros) && erros.length > 0 && erros[0]?.message) {
      return erros[0].message;
    }
    return fallback;
  }

  private limparAvisos(): void {
    this.mensagem.set(null);
    this.erro.set(null);
  }
}
