import { Routes } from '@angular/router';
import { MainLayoutComponent } from './main-layout.component';
import { VenuesListComponent } from './venues/venues-list/venues-list.component';
import { ShowsListComponent } from './shows/shows-list/shows-list.component';
import { EventsListComponent } from './events/events-list/events-list.component';
import { HomeComponent } from './home/home.component';
import { landingPageGuard } from './home/home-redirect.guard';
import { canDeactivateVenueMapEdit } from './venues/venue-map-edit/can-deactivate-venue-map-edit.guard';
import { adminGuard } from './auth/keycloak/admin.guard';

export const routes: Routes = [
  {
    path: '',
    component: MainLayoutComponent,
    children: [
      { path: '', redirectTo: 'home', pathMatch: 'full' },
  { path: 'unauthorized', loadComponent: () => import('./auth/unauthorized/unauthorized.component').then(m => m.UnauthorizedComponent) },
      { path: 'my-account', loadComponent: () => import('./auth/my-account/my-account.component').then(m => m.MyAccountComponent) },
      { path: 'account/edit', loadComponent: () => import('./auth/account-edit/account-edit.component').then(m => m.AccountEditComponent) },
      { path: 'users', canActivate: [adminGuard], loadComponent: () => import('./auth/users-list/users-list.component').then(m => m.UsersListComponent) },
      { path: 'home', component: HomeComponent, canActivate: [landingPageGuard] },
      { path: 'venues', component: VenuesListComponent },
      { path: 'venues/add', loadComponent: () => import('./venues/venue-edit/venue-edit.component').then(m => m.VenueEditComponent) },
      { path: 'venues/:id', loadComponent: () => import('./venues/venue-detail/venue-detail.component').then(m => m.VenueDetailComponent) },
      { path: 'venues/:id/edit', loadComponent: () => import('./venues/venue-edit/venue-edit.component').then(m => m.VenueEditComponent) },
  { path: 'venues/:venueId/map-edit', loadComponent: () => import('./venues/venue-map-edit').then(m => m.VenueMapEditComponent), canDeactivate: [canDeactivateVenueMapEdit] },
  { path: 'venues/:venueId/reservations', loadComponent: () => import('./events/venue-reservation/venue-reservation.component').then(m => m.VenueReservationComponent) },
  { path: 'events/:eventId/reservations', loadComponent: () => import('./events/venue-reservation/venue-reservation.component').then(m => m.VenueReservationComponent) },
  { path: 'events/:eventId/print-map', loadComponent: () => import('./events/print-map/print-map.component').then(m => m.PrintMapComponent) },
      { path: 'venues/:venueId/sectors/:sectorId/seat-edit', loadComponent: () => import('./venues/sector-seat-edit/sector-seat-edit.component').then(m => m.SectorSeatEditComponent) },
      { path: 'shows', component: ShowsListComponent },
      { path: 'shows/add', loadComponent: () => import('./shows/show-edit/show-edit.component').then(m => m.ShowEditComponent) },
      { path: 'shows/:id', loadComponent: () => import('./shows/show-detail').then(m => m.ShowDetailComponent) },
      { path: 'shows/:id/edit', loadComponent: () => import('./shows/show-edit/show-edit.component').then(m => m.ShowEditComponent) },
      { path: 'events', component: EventsListComponent },
      { path: 'events/add', loadComponent: () => import('./events/event-edit/event-edit.component').then(m => m.EventEditComponent) },
      { path: 'events/:id', loadComponent: () => import('./events/event-detail').then(m => m.EventDetailComponent) },
      { path: 'events/:id/edit', loadComponent: () => import('./events/event-edit/event-edit.component').then(m => m.EventEditComponent) },
      // Other routes will be added here as needed
    ]
  }
];
