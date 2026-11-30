import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface Usuario {
  id: number;
  uuid: string;
  statusDesc: string;
  login: string;
  nome: string;
  role: string;
}

export interface CreateUsuarioPayload {
  login: string;
  senha: string;
  nome: string;
  role: string;
}

export interface UpdateUsuarioPayload {
  status?: string;
  login?: string;
  senha?: string;
  nome?: string;
  role?: string;
}

export interface ReadAllUsuario {
  currentPage: number;
  perPage: number;
  total: number;
  usuarios: Usuario[];
}

@Injectable({ providedIn: 'root' })
export class UsuarioService {
  private http = inject(HttpClient);
  private baseUrl = environment.API_URL + '/api/v1/usuario';

  /** Lista paginada para o painel admin. */
  listAll(params?: { search?: string; page?: number; size?: number; sort?: string; direction?: string }): Observable<ReadAllUsuario> {
    let httpParams = new HttpParams();
    if (params?.search) httpParams = httpParams.set('search', params.search);
    if (params?.page !== undefined) httpParams = httpParams.set('page', params.page.toString());
    if (params?.size !== undefined) httpParams = httpParams.set('size', params.size.toString());
    if (params?.sort) httpParams = httpParams.set('sort', params.sort);
    if (params?.direction) httpParams = httpParams.set('direction', params.direction);

    return this.http.get<ReadAllUsuario>(this.baseUrl, { params: httpParams });
  }

  create(payload: CreateUsuarioPayload): Observable<{ id: number; uuid: string; message: string }> {
    return this.http.post<{ id: number; uuid: string; message: string }>(this.baseUrl, payload);
  }

  update(uuid: string, payload: UpdateUsuarioPayload): Observable<{ id: number; uuid: string; message: string }> {
    return this.http.put<{ id: number; uuid: string; message: string }>(`${this.baseUrl}/uuid/${uuid}`, payload);
  }

  /** Atualização parcial (ex.: só o status "AT"/"IN"). */
  patch(uuid: string, payload: UpdateUsuarioPayload): Observable<{ id: number; uuid: string; message: string }> {
    return this.http.patch<{ id: number; uuid: string; message: string }>(`${this.baseUrl}/uuid/${uuid}`, payload);
  }

  remove(uuid: string): Observable<{ id: number; uuid: string; message: string }> {
    return this.http.delete<{ id: number; uuid: string; message: string }>(`${this.baseUrl}/uuid/${uuid}`);
  }
}
