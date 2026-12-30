import { Body, Controller, Delete, Get, Optional, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/auth/jwt/jwt-auth.guard';
import { CurrentUser } from '@/auth/decorators/current-user.decorator';
import type { AuthUser } from '@/auth/types/auth-user.interface';
import { RequirePermissions } from '@/access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '@/access-control/guards/permissions.guard';
import { AllowCompanyAdmins } from '@/access-control/decorators/allow-company-admins.decorator';
import { TasksService } from './tasks.service';
import { TaskErpLinksService } from './task-erp-links.service';
import { TaskRecurrenceService } from './task-recurrence.service';
import { CreateTaskRecurrenceDto, TaskRecurrenceBoardQueryDto, TaskRecurrenceOccurrencesQueryDto, TaskRecurrencePreviewDto, UpdateTaskRecurrenceDto } from './dto/task-recurrence.dto';
import { TaskSalesCandidatesQueryDto, TaskSalesPipelineQueryDto, UpdateTaskSalesStageDto } from './dto/task-sales.dto';
import { TaskBoardAccessGuard } from './task-board-access.guard';
import { AttachTaskSubtasksDto, CopyTaskCategoriesDto, CreateTaskBoardDto, CreateTaskCategoryDto, CreateTaskChecklistDto, CreateTaskChecklistItemDto, CreateTaskColumnDto, CreateTaskCommentDto, CreateTaskDto, CreateTaskErpLinkDto, CreateTaskExternalShareDto, CreateTaskLabelDto, CreateTaskManualWorkLogDto, CreateTaskRelationDto, CreateTaskSubtaskDto, FinishTaskTimerDto, FinishTaskTimerForTaskDto, MoveAllTasksDto, MoveTaskColumnDto, ReactToTaskCommentDto, SetTaskCompletionDto, TaskBoardQueryDto, TaskColumnPreferencesDto, TaskErpLinkCandidatesQueryDto, TaskMyTasksQueryDto, TaskNotificationSettingsDto, TaskPartyQueryDto, TaskRelationCandidatesQueryDto, TaskTimerKeyDto, UpdateTaskBoardDto, UpdateTaskBoardSettingsDto, UpdateTaskBoardMembersDto, UpdateTaskCategoryDto, UpdateTaskChecklistItemDto, UpdateTaskCommentDto, UpdateTaskLabelDto, UpdateTaskDto } from './dto/task.dto';

@UseGuards(JwtAuthGuard, TaskBoardAccessGuard)
@Controller('erp/tasks')
export class TasksController {
  constructor(private readonly service: TasksService, private readonly recurrences: TaskRecurrenceService, @Optional() private readonly erpLinks?: TaskErpLinksService) {}

  @Post('recurrences/preview')
  @RequirePermissions('tasks.read')
  previewRecurrence(@Body() dto: TaskRecurrencePreviewDto) {
    return this.recurrences.preview(dto, dto.count ?? 4);
  }

  @Get('boards/:boardId/recurrences')
  @RequirePermissions('tasks.read')
  getBoardRecurrences(@Param('boardId', ParseUUIDPipe) boardId: string, @Query() query: TaskRecurrenceBoardQueryDto) {
    return this.recurrences.listBoard(boardId, query);
  }

  @Get('boards/:boardId/recurrences/occurrences')
  @RequirePermissions('tasks.read')
  getBoardRecurrenceOccurrences(@Param('boardId', ParseUUIDPipe) boardId: string, @Query() query: TaskRecurrenceOccurrencesQueryDto) {
    return this.recurrences.projectBoardOccurrences(boardId, query);
  }

  @Post(':taskId/recurrence')
  @RequirePermissions('tasks.create', 'tasks.update')
  createTaskRecurrence(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: CreateTaskRecurrenceDto, @CurrentUser() user: AuthUser) {
    return this.recurrences.createForTask(taskId, dto, user);
  }

  @Get(':taskId/recurrence')
  @RequirePermissions('tasks.read')
  getTaskRecurrence(@Param('taskId', ParseUUIDPipe) taskId: string) {
    return this.recurrences.getForTask(taskId);
  }

  @Patch('recurrences/:seriesId')
  @RequirePermissions('tasks.update')
  updateRecurrence(@Param('seriesId', ParseUUIDPipe) seriesId: string, @Body() dto: UpdateTaskRecurrenceDto) {
    return this.recurrences.update(seriesId, dto);
  }

  @Get('erp-links/record/:type/:recordId/tasks')
  @RequirePermissions('tasks.read')
  getTasksForErpRecord(
    @Param('type') type: string,
    @Param('recordId', ParseUUIDPipe) recordId: string,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    return this.erpLinks!.getTasksForRecord(type, recordId, user, request.companyUserRole);
  }

  @Get(':taskId/erp-links/candidates')
  @RequirePermissions('tasks.read')
  getTaskErpLinkCandidates(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Query() query: TaskErpLinkCandidatesQueryDto,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    return this.erpLinks!.getCandidates(taskId, query, user, request.companyUserRole);
  }

  @Get(':taskId/erp-links')
  @RequirePermissions('tasks.read')
  getTaskErpLinks(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.erpLinks!.getLinks(taskId, user, request.companyUserRole);
  }

  @Post(':taskId/erp-links')
  @RequirePermissions('tasks.update')
  createTaskErpLink(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body() dto: CreateTaskErpLinkDto,
    @CurrentUser() user: AuthUser,
    @Req() request: any,
  ) {
    return this.erpLinks!.createLink(taskId, dto, user, request.companyUserRole);
  }

  @Delete(':taskId/erp-links/:linkId')
  @RequirePermissions('tasks.update')
  deleteTaskErpLink(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.erpLinks!.deleteLink(taskId, linkId, user);
  }

  @Get('shared/available')
  hasSharedTasks() {
    return this.service.hasSharedTasks();
  }

  @Get('shared')
  getSharedTasks() {
    return this.service.getSharedTasks();
  }

  @Get(':taskId/share-candidates')
  @RequirePermissions('tasks.update')
  getTaskShareCandidates(@Param('taskId', ParseUUIDPipe) taskId: string) {
    return this.service.getTaskShareCandidates(taskId);
  }

  @Get(':taskId/share-candidates/:recipientCompanyId/users')
  @RequirePermissions('tasks.update')
  getTaskShareUsers(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('recipientCompanyId', ParseUUIDPipe) recipientCompanyId: string,
  ) {
    return this.service.getTaskShareUsers(taskId, recipientCompanyId);
  }

  @Get(':taskId/shares')
  @RequirePermissions('tasks.read')
  getTaskExternalShares(@Param('taskId', ParseUUIDPipe) taskId: string) {
    return this.service.getTaskExternalShares(taskId);
  }

  @Post(':taskId/shares')
  @RequirePermissions('tasks.update')
  createTaskExternalShare(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body() dto: CreateTaskExternalShareDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.createTaskExternalShare(taskId, dto, user);
  }

  @Delete('shares/:shareId')
  @RequirePermissions('tasks.update')
  deleteTaskExternalShare(@Param('shareId', ParseUUIDPipe) shareId: string) {
    return this.service.deleteTaskExternalShare(shareId);
  }

  @Get('notification-settings')
  @RequirePermissions('tasks.read')
  getNotificationSettings() {
    return this.service.getNotificationSettings();
  }

  @Put('notification-settings')
  @UseGuards(PermissionsGuard)
  @AllowCompanyAdmins()
  @RequirePermissions('companies.update')
  updateNotificationSettings(@Body() dto: TaskNotificationSettingsDto, @CurrentUser() user: AuthUser) {
    return this.service.updateNotificationSettings(dto, user);
  }

  @Get(':taskId/checklists')
  @RequirePermissions('tasks.read')
  getChecklists(@Param('taskId', ParseUUIDPipe) taskId: string) {
    return this.service.getChecklists(taskId);
  }

  @Post(':taskId/checklists')
  @RequirePermissions('tasks.update')
  createChecklist(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: CreateTaskChecklistDto, @CurrentUser() user: AuthUser) {
    return this.service.createChecklist(taskId, dto, user);
  }

  @Delete('checklists/:checklistId')
  @RequirePermissions('tasks.update')
  deleteChecklist(@Param('checklistId', ParseUUIDPipe) checklistId: string, @CurrentUser() user: AuthUser) {
    return this.service.deleteChecklist(checklistId, user);
  }

  @Post('checklists/:checklistId/items')
  @RequirePermissions('tasks.update')
  createChecklistItem(@Param('checklistId', ParseUUIDPipe) checklistId: string, @Body() dto: CreateTaskChecklistItemDto, @CurrentUser() user: AuthUser) {
    return this.service.createChecklistItem(checklistId, dto, user);
  }

  @Patch('checklist-items/:itemId')
  @RequirePermissions('tasks.update')
  updateChecklistItem(@Param('itemId', ParseUUIDPipe) itemId: string, @Body() dto: UpdateTaskChecklistItemDto, @CurrentUser() user: AuthUser) {
    return this.service.updateChecklistItem(itemId, dto, user);
  }

  @Delete('checklist-items/:itemId')
  @RequirePermissions('tasks.update')
  deleteChecklistItem(@Param('itemId', ParseUUIDPipe) itemId: string, @CurrentUser() user: AuthUser) {
    return this.service.deleteChecklistItem(itemId, user);
  }

  @Post('checklist-items/:itemId/convert-to-task')
  @RequirePermissions('tasks.create', 'tasks.update')
  convertChecklistItemToTask(@Param('itemId', ParseUUIDPipe) itemId: string, @CurrentUser() user: AuthUser) {
    return this.service.convertChecklistItemToTask(itemId, user);
  }

  @Get('boards')
  @RequirePermissions('tasks.read')
  getBoards(@Query('skip') skip?: string, @Query('take') take?: string, @CurrentUser() user?: AuthUser, @Req() request?: any) {
    return this.service.getBoards(Number(skip), Number(take), user?.id, request?.companyUserRole);
  }

  @Get('boards/:boardId/members')
  @RequirePermissions('tasks.read')
  getBoardMembers(@Param('boardId', ParseUUIDPipe) boardId: string, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getBoardMembers(boardId, user.id, request.companyUserRole);
  }

  @Put('boards/:boardId/members')
  @RequirePermissions('tasks.update')
  async updateBoardMembers(@Param('boardId', ParseUUIDPipe) boardId: string, @Body() dto: UpdateTaskBoardMembersDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    await this.service.assertBoardAccess(boardId, user.id, request.companyUserRole, true);
    return this.service.updateBoardMembers(boardId, dto.members, user, request.companyUserRole);
  }

  @Get('my')
  @RequirePermissions('tasks.read')
  getMyTasks(@Query() query: TaskMyTasksQueryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getMyTasks(query.date, user.id, request.companyUserRole);
  }

  @Get('follow-up')
  @RequirePermissions('tasks.read')
  getTaskFollowUps(@CurrentUser() user: AuthUser, @Query('days') days?: string, @Req() request?: any) {
    return this.service.getTaskFollowUps(user.id, days === undefined ? 7 : Number(days), request?.companyUserRole);
  }

  @Get('sales/pipeline')
  @RequirePermissions('tasks.read')
  getSalesPipeline(@Query() query: TaskSalesPipelineQueryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getSalesPipeline(query, user.id, request.companyUserRole);
  }

  @Get('sales/candidates')
  @RequirePermissions('tasks.read')
  getSalesCandidates(@Query() query: TaskSalesCandidatesQueryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getSalesCandidates(query.search, user.id, request.companyUserRole);
  }

  @Patch(':taskId/sales-stage')
  @RequirePermissions('tasks.update')
  updateSalesStage(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body() dto: UpdateTaskSalesStageDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.updateSalesStage(taskId, dto.stage, user.id);
  }

  @Post('boards')
  @RequirePermissions('tasks.create')
  createBoard(@Body() dto: CreateTaskBoardDto, @CurrentUser() user: AuthUser) {
    return this.service.createBoard(dto, user);
  }

  @Patch('boards/:boardId')
  @RequirePermissions('tasks.update')
  updateBoard(@Param('boardId', ParseUUIDPipe) boardId: string, @Body() dto: UpdateTaskBoardDto, @CurrentUser() user: AuthUser) {
    return this.service.updateBoard(boardId, dto, user);
  }

  @Patch('boards/:boardId/settings')
  @RequirePermissions('tasks.update')
  updateBoardSettings(@Param('boardId', ParseUUIDPipe) boardId: string, @Body() dto: UpdateTaskBoardSettingsDto, @CurrentUser() user: AuthUser) {
    return this.service.updateBoardSettings(boardId, dto, user);
  }

  @Get('members')
  @RequirePermissions('tasks.read')
  getMembers() {
    return this.service.getMembers();
  }

  @Get('labels')
  @RequirePermissions('tasks.read')
  getLabels() {
    return this.service.getLabels();
  }

  @Post('labels')
  @RequirePermissions('tasks.update')
  createLabel(@Body() dto: CreateTaskLabelDto, @CurrentUser() user: AuthUser) {
    return this.service.createLabel(dto, user);
  }

  @Patch('labels/:labelId')
  @RequirePermissions('tasks.update')
  updateLabel(@Param('labelId', ParseUUIDPipe) labelId: string, @Body() dto: UpdateTaskLabelDto) {
    return this.service.updateLabel(labelId, dto);
  }

  @Get('categories')
  @RequirePermissions('tasks.read')
  getCategories(@CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getCategories(undefined, user.id, request.companyUserRole);
  }

  @Get('boards/:boardId/categories')
  @RequirePermissions('tasks.read')
  getBoardCategories(@Param('boardId', ParseUUIDPipe) boardId: string, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getCategories(boardId, user.id, request.companyUserRole);
  }

  @Post('boards/:boardId/categories')
  @RequirePermissions('tasks.update')
  createCategory(@Param('boardId', ParseUUIDPipe) boardId: string, @Body() dto: CreateTaskCategoryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.createCategory(boardId, dto, user, request.companyUserRole);
  }

  @Post('boards/:boardId/categories/copy')
  @RequirePermissions('tasks.update')
  copyCategoriesToBoard(@Param('boardId', ParseUUIDPipe) boardId: string, @Body() dto: CopyTaskCategoriesDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.copyCategoriesToBoard(boardId, dto.categories, user, request.companyUserRole);
  }

  @Get(':taskId/work-logs')
  @RequirePermissions('tasks.read')
  getWorkLogs(@Param('taskId', ParseUUIDPipe) taskId: string) {
    return this.service.getWorkLogs(taskId);
  }

  @Get('timer/active')
  @RequirePermissions('tasks.read')
  getActiveTaskTimer(@CurrentUser() user: AuthUser) {
    return this.service.getActiveTaskTimer(user);
  }

  @Post(':taskId/timer/start')
  @RequirePermissions('tasks.update')
  startTaskTimer(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: AuthUser) {
    return this.service.startTaskTimer(taskId, user);
  }

  @Patch('timer/pause')
  @RequirePermissions('tasks.update')
  pauseTaskTimer(@CurrentUser() user: AuthUser) {
    return this.service.pauseTaskTimer(user);
  }

  @Patch('timer/resume')
  @RequirePermissions('tasks.update')
  resumeTaskTimer(@CurrentUser() user: AuthUser) {
    return this.service.resumeTaskTimer(user);
  }

  @Patch('timer/continuation/confirm')
  @RequirePermissions('tasks.update')
  confirmTaskTimerContinuation(@CurrentUser() user: AuthUser) {
    return this.service.confirmTaskTimerContinuation(user);
  }

  @Post('timer/finish')
  @RequirePermissions('tasks.update')
  finishTaskTimer(@Body() dto: FinishTaskTimerDto, @CurrentUser() user: AuthUser) {
    return this.service.finishTaskTimer(dto, user);
  }

  @Get('timers')
  @RequirePermissions('tasks.read')
  listTaskTimers(@Query('cursor', new ParseUUIDPipe({ optional: true })) cursor: string | undefined, @CurrentUser() user: AuthUser) {
    return this.service.listTaskTimers(user, cursor);
  }

  @Post(':taskId/timers/start')
  @RequirePermissions('tasks.update')
  openTaskTimer(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: AuthUser) {
    return this.service.startTaskTimer(taskId, user, false);
  }

  @Patch(':taskId/timers/pause')
  @RequirePermissions('tasks.update')
  pauseTaskTimerForTask(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: TaskTimerKeyDto, @CurrentUser() user: AuthUser) {
    return this.service.pauseTaskTimer(user, { task_id: taskId, timer_key: dto.timer_key });
  }

  @Patch(':taskId/timers/resume')
  @RequirePermissions('tasks.update')
  resumeTaskTimerForTask(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: TaskTimerKeyDto, @CurrentUser() user: AuthUser) {
    return this.service.resumeTaskTimer(user, { task_id: taskId, timer_key: dto.timer_key });
  }

  @Patch(':taskId/timers/continuation/confirm')
  @RequirePermissions('tasks.update')
  confirmTaskTimerForTask(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: TaskTimerKeyDto, @CurrentUser() user: AuthUser) {
    return this.service.confirmTaskTimerContinuation(user, { task_id: taskId, timer_key: dto.timer_key });
  }

  @Post(':taskId/timers/finish')
  @RequirePermissions('tasks.update')
  finishTaskTimerForTask(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: FinishTaskTimerForTaskDto, @CurrentUser() user: AuthUser) {
    return this.service.finishTaskTimer(dto, user, { task_id: taskId, timer_key: dto.timer_key });
  }

  @Post(':taskId/work-logs')
  @RequirePermissions('tasks.update')
  addManualWorkLog(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: CreateTaskManualWorkLogDto, @CurrentUser() user: AuthUser) {
    return this.service.addManualWorkLog(taskId, dto, user);
  }

  @Patch('categories/:categoryId')
  @RequirePermissions('tasks.update')
  updateCategory(@Param('categoryId', ParseUUIDPipe) categoryId: string, @Body() dto: UpdateTaskCategoryDto) {
    return this.service.updateCategory(categoryId, dto);
  }

  @Get('by-party/:partyId')
  @RequirePermissions('tasks.read')
  getTasksByParty(@Param('partyId', ParseUUIDPipe) partyId: string, @Query() query: TaskPartyQueryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getTasksByParty(partyId, query.limit, user.id, request.companyUserRole);
  }

  @Get('boards/:boardId')
  @RequirePermissions('tasks.read')
  getBoard(@Param('boardId', ParseUUIDPipe) boardId: string, @Query() query: TaskBoardQueryDto, @CurrentUser() user: AuthUser) {
    return this.service.getBoard(boardId, query, user.id);
  }

  @Get('boards/:boardId/columns')
  @RequirePermissions('tasks.read')
  getBoardColumns(@Param('boardId', ParseUUIDPipe) boardId: string) {
    return this.service.getBoardColumns(boardId);
  }

  @Get('boards/:boardId/time-summary')
  @RequirePermissions('tasks.read')
  getBoardTimeSummary(@Param('boardId', ParseUUIDPipe) boardId: string, @Query() query: TaskBoardQueryDto, @CurrentUser() user: AuthUser) {
    return this.service.getBoardTimeSummary(boardId, query, user.id);
  }

  @Post('boards/:boardId/columns')
  @RequirePermissions('tasks.create')
  createColumn(@Param('boardId', ParseUUIDPipe) boardId: string, @Body() dto: CreateTaskColumnDto, @CurrentUser() user: AuthUser) {
    return this.service.createColumn(boardId, dto, user);
  }

  @Patch('columns/:columnId/position')
  @RequirePermissions('tasks.update')
  moveColumn(@Param('columnId', ParseUUIDPipe) columnId: string, @Body() dto: MoveTaskColumnDto, @CurrentUser() user: AuthUser) {
    return this.service.moveColumn(columnId, dto, user);
  }

  @Post('columns/:columnId/copy')
  @RequirePermissions('tasks.create')
  copyColumn(@Param('columnId', ParseUUIDPipe) columnId: string, @CurrentUser() user: AuthUser) {
    return this.service.copyColumn(columnId, user);
  }

  @Post('columns/:columnId/move-tasks')
  @RequirePermissions('tasks.update')
  moveAllTasks(@Param('columnId', ParseUUIDPipe) columnId: string, @Body() dto: MoveAllTasksDto, @CurrentUser() user: AuthUser) {
    return this.service.moveAllTasks(columnId, dto, user);
  }

  @Patch('columns/:columnId/preferences')
  @RequirePermissions('tasks.update')
  updateColumnPreferences(@Param('columnId', ParseUUIDPipe) columnId: string, @Body() dto: TaskColumnPreferencesDto, @CurrentUser() user: AuthUser) {
    return this.service.updateColumnPreferences(columnId, user.id, dto);
  }

  @Get(':taskId/comments')
  @RequirePermissions('tasks.read')
  getComments(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: AuthUser) {
    return this.service.getComments(taskId, user.id);
  }

  @Get(':taskId/comments/:commentId/reactions/users')
  @RequirePermissions('tasks.read')
  getCommentReactionUsers(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Query('emoji') emoji: string,
  ) {
    return this.service.getCommentReactionUsers(taskId, commentId, emoji);
  }

  @Get(':taskId/history')
  @RequirePermissions('tasks.read')
  getTaskHistory(@Param('taskId', ParseUUIDPipe) taskId: string, @Query('cursor') cursor?: string) {
    return this.service.getTaskHistory(taskId, cursor);
  }

  @Post(':taskId/comments')
  @RequirePermissions('tasks.comment')
  createComment(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: CreateTaskCommentDto, @CurrentUser() user: AuthUser) {
    return this.service.createComment(taskId, dto, user);
  }

  @Patch(':taskId/comments/:commentId')
  @RequirePermissions('tasks.comment')
  updateComment(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body() dto: UpdateTaskCommentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.updateComment(taskId, commentId, dto, user);
  }

  @Delete(':taskId/comments/:commentId')
  @RequirePermissions('tasks.comment')
  deleteComment(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.deleteComment(taskId, commentId, user);
  }

  @Post(':taskId/comments/:commentId/reactions')
  @RequirePermissions('tasks.comment')
  setCommentReaction(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body() dto: ReactToTaskCommentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.setCommentReaction(taskId, commentId, dto, user);
  }

  @Delete(':taskId/comments/:commentId/reactions')
  @RequirePermissions('tasks.comment')
  removeCommentReaction(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.removeCommentReaction(taskId, commentId, user);
  }

  @Get(':taskId')
  @RequirePermissions('tasks.read')
  getTask(@Param('taskId', ParseUUIDPipe) taskId: string) {
    return this.service.getTask(taskId);
  }

  @Get(':taskId/relations/candidates')
  @RequirePermissions('tasks.read')
  getTaskRelationCandidates(@Param('taskId', ParseUUIDPipe) taskId: string, @Query() query: TaskRelationCandidatesQueryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getTaskRelationCandidates(taskId, query, user.id, request.companyUserRole);
  }

  @Post(':taskId/subtasks')
  @RequirePermissions('tasks.create')
  createSubtask(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: CreateTaskSubtaskDto, @CurrentUser() user: AuthUser) {
    return this.service.createSubtask(taskId, dto, user);
  }

  @Get(':taskId/subtasks/candidates')
  @RequirePermissions('tasks.read')
  getSubtaskCandidates(@Param('taskId', ParseUUIDPipe) taskId: string, @Query() query: TaskRelationCandidatesQueryDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.getSubtaskCandidates(taskId, query, user.id, request.companyUserRole);
  }

  @Post(':taskId/subtasks/attach')
  @RequirePermissions('tasks.update')
  attachSubtasks(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: AttachTaskSubtasksDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.attachSubtasks(taskId, dto.task_ids, user, request.companyUserRole);
  }

  @Post(':taskId/relations')
  @RequirePermissions('tasks.update')
  createTaskRelation(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: CreateTaskRelationDto, @CurrentUser() user: AuthUser, @Req() request: any) {
    return this.service.createTaskRelation(taskId, dto, user, request.companyUserRole);
  }

  @Delete(':taskId/relations/:relatedTaskId')
  @RequirePermissions('tasks.update')
  deleteTaskRelation(@Param('taskId', ParseUUIDPipe) taskId: string, @Param('relatedTaskId', ParseUUIDPipe) relatedTaskId: string, @CurrentUser() user: AuthUser) {
    return this.service.deleteTaskRelation(taskId, relatedTaskId, user);
  }

  @Post('boards/:boardId/tasks')
  @RequirePermissions('tasks.create')
  createTask(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Body() dto: CreateTaskDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.createTask(boardId, dto, user);
  }

  @Patch(':taskId/completion')
  @RequirePermissions('tasks.update')
  setTaskCompletion(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: SetTaskCompletionDto, @CurrentUser() user: AuthUser) {
    return this.service.setTaskCompletion(taskId, dto, user);
  }

  @Patch(':taskId')
  @RequirePermissions('tasks.update')
  updateTask(@Param('taskId', ParseUUIDPipe) taskId: string, @Body() dto: UpdateTaskDto, @CurrentUser() user: AuthUser) {
    return this.service.updateTask(taskId, dto, user);
  }

  @Delete(':taskId')
  @RequirePermissions('tasks.delete')
  deleteTask(@Param('taskId', ParseUUIDPipe) taskId: string, @CurrentUser() user: AuthUser) {
    return this.service.deleteTask(taskId, user);
  }
}
