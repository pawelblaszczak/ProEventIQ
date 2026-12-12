import { CanActivateFn, Router } from '@angular/router';
import { inject } from '@angular/core';
import { KeycloakAuthService } from './keycloak.service';

export const adminGuard: CanActivateFn = (route, state) => {
  const auth = inject(KeycloakAuthService);
  const router = inject(Router);

  const realmAccess = auth.profile()?.['realm_access'] as { roles?: string[] } | undefined;
  if (auth.isAuthenticated() && realmAccess?.roles?.includes('ADMIN')) {
    return true;
  }

  router.navigate(['/unauthorized'], { queryParams: { from: state.url } });
  return false;
};
