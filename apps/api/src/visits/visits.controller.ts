import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { StaffRole } from '@prisma/client';
import { StaffJwtGuard } from '../auth/staff-jwt.guard';
import { RolesGuard } from '../rbac/roles.guard';
import { Roles } from '../rbac/roles.decorator';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import {
  AddCorrectionDto,
  AddDiagnosisDto,
  AddNoteDto,
  OpenWalkInVisitDto,
  SavePrescriptionDto,
  VitalsDto,
} from './visits.dto';
import { VisitsService } from './visits.service';

/**
 * Visits (docs/06-api-design.md Phase 2):
 * POST /visits (walk-in, REC/BA/DOC/SA), GET /visits/{id} (DOC own / BA branch / SA),
 * content mutations (PATCH vitals, POST notes/diagnoses, DELETE diagnosis),
 * prescription (GET/POST /visits/{id}/prescription — write DOC-own only)
 * — guard level accepts SA/BA/DOC/REC; the service enforces authoring rules.
 */
@Controller('visits')
@UseGuards(StaffJwtGuard, RolesGuard)
export class VisitsController {
  constructor(private readonly visits: VisitsService) {}

  @Post()
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async openWalkIn(@Body() dto: OpenWalkInVisitDto, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.visits.openWalkIn(req.user, dto) };
  }

  @Get(':id')
  @Roles(StaffRole.DOCTOR, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async get(@Param('id') id: string, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.visits.get(id, req.user) };
  }

  @Patch(':id/vitals')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async updateVitals(
    @Param('id') id: string,
    @Body() dto: VitalsDto,
    @Req() req: { user: StaffPrincipal }
  ) {
    return { data: await this.visits.updateVitals(id, dto, req.user) };
  }

  @Post(':id/notes')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async addNote(
    @Param('id') id: string,
    @Body() dto: AddNoteDto,
    @Req() req: { user: StaffPrincipal }
  ) {
    return { data: await this.visits.addNote(id, dto, req.user) };
  }

  @Post(':id/diagnoses')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async addDiagnosis(
    @Param('id') id: string,
    @Body() dto: AddDiagnosisDto,
    @Req() req: { user: StaffPrincipal }
  ) {
    return { data: await this.visits.addDiagnosis(id, dto, req.user) };
  }

  @Delete(':id/diagnoses/:diagnosisId')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async removeDiagnosis(
    @Param('id') id: string,
    @Param('diagnosisId') diagnosisId: string,
    @Req() req: { user: StaffPrincipal }
  ) {
    await this.visits.removeDiagnosis(id, diagnosisId, req.user);
    return { data: null };
  }

  @Get(':id/prescription')
  @Roles(StaffRole.DOCTOR, StaffRole.BRANCH_ADMIN, StaffRole.SUPER_ADMIN)
  async getPrescription(@Param('id') id: string, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.visits.getPrescription(id, req.user) };
  }

  @Post(':id/prescription')
  @Roles(StaffRole.RECEPTIONIST, StaffRole.BRANCH_ADMIN, StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async savePrescription(
    @Param('id') id: string,
    @Body() dto: SavePrescriptionDto,
    @Req() req: { user: StaffPrincipal }
  ) {
    return { data: await this.visits.savePrescription(id, dto, req.user) };
  }

  @Post(':id/complete')
  @HttpCode(200)
  @Roles(StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async complete(@Param('id') id: string, @Req() req: { user: StaffPrincipal }) {
    return { data: await this.visits.complete(id, req.user) };
  }

  @Post(':id/corrections')
  @Roles(StaffRole.DOCTOR, StaffRole.SUPER_ADMIN)
  async addCorrection(
    @Param('id') id: string,
    @Body() dto: AddCorrectionDto,
    @Req() req: { user: StaffPrincipal }
  ) {
    return { data: await this.visits.addCorrection(id, dto, req.user) };
  }
}
